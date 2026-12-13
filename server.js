require('dotenv').config();
const express = require('express');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const { Telegraf, Markup } = require('telegraf');

const app = express();

// ====== CẤU HÌNH TOKEN & ID NHÓM ======
const BOT_TOKEN =
  process.env.TELEGRAM_BOT_TOKEN ||
  '8785235098:8785235098:AAHqrDcclHeeUii5CCKsvcIYfY7YQZNB7jQ';
const SOURCE_GROUP_ID = Number(process.env.SOURCE_GROUP_ID || -1003645575289); // Nhóm duyệt hồ sơ
const MDM_GROUP_ID = Number(process.env.MDM_GROUP_ID || -1004430700287); // Nhóm MDM
const ICLOUD_GROUP_ID = Number(process.env.ICLOUD_GROUP_ID || -1003472574391); // Nhóm iCloud
const PORT = Number(process.env.PORT || 3000);
// ======================================

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 15 * 1024 * 1024, // Tối đa 15MB mỗi ảnh
    files: 3,
  },
});

const PENDING_FILE = path.join(__dirname, 'pending_review.json');
const MAX_AGE_MS = 24 * 60 * 60 * 1000; // Tự dọn hồ sơ cũ sau 24h

function loadState() {
  try {
    if (!fs.existsSync(PENDING_FILE)) {
      return { pending: new Map(), handledIds: new Set() };
    }
    const raw = JSON.parse(fs.readFileSync(PENDING_FILE, 'utf8'));
    const now = Date.now();
    const pending = new Map();
    const handledIds = new Set(
      Array.isArray(raw.handledIds) ? raw.handledIds.map(Number).filter(Number.isFinite) : []
    );

    const sourceEntries =
      raw.pending && typeof raw.pending === 'object' ? raw.pending : raw;

    for (const [key, val] of Object.entries(sourceEntries)) {
      if (key === 'handledIds') continue;
      const id = Number(key);
      if (!Number.isFinite(id) || !val) continue;
      if (handledIds.has(id)) continue;
      if (val.createdAt && now - val.createdAt > MAX_AGE_MS) continue;
      pending.set(id, val);
    }

    return { pending, handledIds };
  } catch (err) {
    console.error('❌ Lỗi đọc pending_review.json:', err.message);
    return { pending: new Map(), handledIds: new Set() };
  }
}

function saveState(pendingMap, handledSet) {
  try {
    const payload = {
      pending: Object.fromEntries(pendingMap.entries()),
      handledIds: Array.from(handledSet).slice(-1000),
    };
    const tempFile = `${PENDING_FILE}.tmp`;
    fs.writeFileSync(tempFile, JSON.stringify(payload, null, 2), 'utf8');
    fs.renameSync(tempFile, PENDING_FILE);
  } catch (err) {
    console.error('❌ Lỗi ghi pending_review.json:', err.message);
  }
}

const bot = new Telegraf(BOT_TOKEN);
const { pending: pendingReview, handledIds } = loadState();
saveState(pendingReview, handledIds);

bot.catch((err, ctx) => {
  console.error(
    `❌ Lỗi Telegraf (${ctx ? ctx.updateType : 'unknown'}):`,
    err && err.message ? err.message : err
  );
});

function resolveTargetGroupId(meta = {}) {
  if (meta.vtdType === 'icloud') return ICLOUD_GROUP_ID;
  if (meta.vtdType === 'store') return MDM_GROUP_ID;
  if (meta.category === 'Trả Góp Máy') return MDM_GROUP_ID;
  return MDM_GROUP_ID;
}

function buildDecisionKeyboard(recordId) {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback('✅ Duyệt', `approve_${recordId}`),
      Markup.button.callback('❌ Không duyệt', `reject_${recordId}`),
    ],
  ]);
}

async function cleanupPhotos(ctx, photoIds = []) {
  for (const photoId of photoIds) {
    await ctx.telegram.deleteMessage(SOURCE_GROUP_ID, photoId).catch(() => {});
  }
}

// Khóa cứng mỗi hồ sơ chỉ xử lý 1 lần
function claimOnce(sourceMessageId) {
  if (handledIds.has(sourceMessageId)) return null;
  const reviewData = pendingReview.get(sourceMessageId);
  if (!reviewData) return null;

  handledIds.add(sourceMessageId);
  pendingReview.delete(sourceMessageId);
  saveState(pendingReview, handledIds);
  return reviewData;
}

function releaseClaim(sourceMessageId, reviewData) {
  handledIds.delete(sourceMessageId);
  pendingReview.set(sourceMessageId, reviewData);
  saveState(pendingReview, handledIds);
}

function formatApplicationMessage(data = {}) {
  let categoryText = (data.category || 'HỒ SƠ').toUpperCase();
  if (data.category === 'Vay Tiêu Dùng') {
    if (data.vtd_type === 'icloud') categoryText += ' (Tài Lộc iCloud)';
    else if (data.vtd_type === 'store') categoryText += ' (Thông Qua Cửa Hàng)';
  }

  let message =
    `📌 LOẠI HỒ SƠ: ${categoryText}\n` +
    `Tên khách hàng : ${data.fullname || ''}\n` +
    `Sdt : ${data.phone || ''}\n` +
    `Sdt zalo : ${data.zalo_phone || ''}\n` +
    `Nghề nghiệp : ${data.job || ''}\n` +
    `Địa chỉ : ${data.address || ''}\n` +
    `Tên người thân : ${data.parent_name || ''}\n` +
    `SDT người thân : ${data.parent_phone || ''}\n` +
    `Link fb khách hàng : ${data.fb_kh || ''}\n` +
    `Loại máy : ${data.device_type || ''}\n` +
    `Dung lượng máy : ${data.device_storage || ''}\n` +
    `IMEI 1 : ${data.imei1 || ''}\n` +
    `IMEI 2 : ${data.imei2 || ''}\n` +
    `Seri máy : ${data.seri || ''}`;

  if (data.category === 'Trả Góp Máy') {
    message +=
      `\nGiá trị máy : ${data.device_value || ''}` +
      `\nTrả trước : ${data.prepaid_amount || ''}` +
      `\nTên cửa hàng : ${data.store_name || ''}` +
      `\nSố điện thoại cửa hàng : ${data.store_phone || ''}` +
      `\nĐịa chỉ cửa hàng : ${data.store_address || ''}` +
      `\nSố tiền vay + tháng : ${data.loan_info || ''}` +
      `\nGóp hàng tháng: ${data.monthly_payment || ''}`;
  } else {
    if (data.vtd_type === 'icloud') {
      message +=
        `\nMáy chủ : ${data.server || ''}` +
        `\nCTV : ${data.staff || ''}`;
    } else if (data.vtd_type === 'store') {
      message +=
        `\nTên cửa hàng : ${data.store_name || ''}` +
        `\nSố điện thoại cửa hàng : ${data.store_phone || ''}` +
        `\nĐịa chỉ cửa hàng : ${data.store_address || ''}`;
    }

    message +=
      `\nSố tiền vay + tháng : ${data.loan_info || ''}` +
      `\nGóp hàng tháng: ${data.monthly_payment || ''}`;
  }

  return message;
}

app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

// Phục vụ static từ public/ hoặc thư mục hiện tại
const publicDir = path.join(__dirname, 'public');
if (fs.existsSync(publicDir)) {
  app.use(express.static(publicDir));
}
app.use(express.static(__dirname));

app.get('/health', (req, res) => {
  res.json({
    ok: true,
    pendingCount: pendingReview.size,
    handledCount: handledIds.size,
  });
});

// Middleware nhận form và bắt lỗi multer gọn gàng
const uploadFieldsMiddleware = upload.fields([
  { name: 'cccd_front', maxCount: 1 },
  { name: 'cccd_back', maxCount: 1 },
  { name: 'portrait', maxCount: 1 },
]);

app.post('/api/submit-form', (req, res) => {
  uploadFieldsMiddleware(req, res, async (uploadErr) => {
    if (uploadErr) {
      console.error('❌ Lỗi upload file:', uploadErr.message);
      return res.status(400).json({
        success: false,
        message:
          uploadErr.code === 'LIMIT_FILE_SIZE'
            ? 'Ảnh vượt quá dung lượng cho phép (tối đa 15MB/ảnh).'
            : `Lỗi tải file lên: ${uploadErr.message}`,
      });
    }

    try {
      const data = req.body || {};
      const files = req.files || {};
      const message = formatApplicationMessage(data);

      // 1. Gửi tin nhắn hồ sơ kèm 2 nút Duyệt / Không duyệt
      const sentMsg = await bot.telegram.sendMessage(
        SOURCE_GROUP_ID,
        message,
        buildDecisionKeyboard('pending')
      );
      const rootMsgId = sentMsg.message_id;

      await bot.telegram.editMessageReplyMarkup(
        SOURCE_GROUP_ID,
        rootMsgId,
        undefined,
        buildDecisionKeyboard(rootMsgId).reply_markup
      );

      // 2. Gửi 3 ảnh lên nhóm duyệt và lưu lại ID để dọn dẹp khi Không duyệt
      const photoMsgIds = [];
      const customerLabel = data.fullname || data.phone || 'Khách hàng';

      const sendPhotoField = async (fileArr, caption) => {
        if (fileArr && fileArr[0] && fileArr[0].buffer) {
          const photoMsg = await bot.telegram.sendPhoto(
            SOURCE_GROUP_ID,
            {
              source: fileArr[0].buffer,
              filename: fileArr[0].originalname || 'image.jpg',
            },
            { caption }
          );
          photoMsgIds.push(photoMsg.message_id);
        }
      };

      await sendPhotoField(files.cccd_front, `🪪 CCCD Trước - ${customerLabel}`);
      await sendPhotoField(files.cccd_back, `🪪 CCCD Sau - ${customerLabel}`);
      await sendPhotoField(files.portrait, `👤 Chân Dung - ${customerLabel}`);

      pendingReview.set(rootMsgId, {
        sourceMessageId: rootMsgId,
        photoIds: photoMsgIds,
        category: data.category || '',
        vtdType: data.vtd_type || '',
        rawText: message,
        createdAt: Date.now(),
      });
      saveState(pendingReview, handledIds);

      return res.json({ success: true, message: 'Gửi hồ sơ thành công!' });
    } catch (error) {
      console.error('❌ Lỗi xử lý gửi form:', error.message);
      return res.status(500).json({
        success: false,
        message: error.message || 'Lỗi máy chủ khi gửi hồ sơ.',
      });
    }
  });
});

// Nút ✅ Duyệt: chuyển hồ sơ sang nhóm MDM hoặc iCloud (không kèm ảnh)
bot.action(/^approve_(\d+)$/, async (ctx) => {
  const sourceMessageId = Number(ctx.match[1]);
  const reviewData = claimOnce(sourceMessageId);

  if (!reviewData) {
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
    await ctx
      .answerCbQuery('Hồ sơ này đã được xử lý trước đó!', { show_alert: true })
      .catch(() => {});
    return;
  }

  try {
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});

    const targetGroupId = resolveTargetGroupId(reviewData);
    const targetLabel =
      targetGroupId === ICLOUD_GROUP_ID ? 'nhóm iCloud' : 'nhóm MDM';

    try {
      await ctx.telegram.forwardMessage(
        targetGroupId,
        SOURCE_GROUP_ID,
        sourceMessageId
      );
    } catch (forwardErr) {
      // Fallback gửi trực tiếp nội dung nếu forward gặp lỗi
      await ctx.telegram.sendMessage(targetGroupId, reviewData.rawText);
    }

    await ctx
      .editMessageText(
        `${reviewData.rawText}\n\n✅ ĐÃ DUYỆT và chuyển sang ${targetLabel} (không kèm ảnh).`
      )
      .catch(() => {});

    await ctx.answerCbQuery(`Đã duyệt -> ${targetLabel}!`).catch(() => {});
  } catch (err) {
    releaseClaim(sourceMessageId, reviewData);
    console.error('❌ Lỗi duyệt hồ sơ:', err.message);
    await ctx
      .answerCbQuery('Có lỗi khi chuyển hồ sơ, vui lòng thử lại!', {
        show_alert: true,
      })
      .catch(() => {});
  }
});

// Nút ❌ Không duyệt: xóa ảnh đính kèm và cập nhật trạng thái
bot.action(/^reject_(\d+)$/, async (ctx) => {
  const sourceMessageId = Number(ctx.match[1]);
  const reviewData = claimOnce(sourceMessageId);

  if (!reviewData) {
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
    await ctx
      .answerCbQuery('Hồ sơ này đã được xử lý trước đó!', { show_alert: true })
      .catch(() => {});
    return;
  }

  try {
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
    await cleanupPhotos(ctx, reviewData.photoIds);
    await ctx
      .editMessageText(`${reviewData.rawText}\n\n❌ KHÔNG DUYỆT hồ sơ.`)
      .catch(() => {});
    await ctx.answerCbQuery('Đã từ chối hồ sơ!').catch(() => {});
  } catch (err) {
    releaseClaim(sourceMessageId, reviewData);
    console.error('❌ Lỗi không duyệt hồ sơ:', err.message);
    await ctx
      .answerCbQuery('Có lỗi xảy ra, vui lòng thử lại!', { show_alert: true })
      .catch(() => {});
  }
});

bot
  .launch()
  .then(() => {
    console.log('🤖 Bot Telegram đã khởi động thành công');
  })
  .catch((err) => {
    console.error('❌ Lỗi khởi động Bot Telegram:', err.message);
  });

app.listen(PORT, () => {
  console.log(`🚀 Hệ thống Backend và Bot đang chạy tại: http://localhost:${PORT}`);
});

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
