const dns = require('dns');
if (typeof dns.setDefaultResultOrder === 'function') {
  dns.setDefaultResultOrder('ipv4first');
}

const express = require('express');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const { Telegraf, Markup } = require('telegraf');

const app = express();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
});

// ====== CẤU HÌNH TOKEN & ID NHÓM ======
const RAW_TOKEN =
  process.env.TELEGRAM_BOT_TOKEN ||
  process.env.BOT_TOKEN ||
  '8785235098:AAF4YEV_ZhWYZfBZII3jS4Sf0x9eJrrFzHg';

function normalizeToken(raw) {
  const cleaned = String(raw || '').trim();
  if (!cleaned) return '';
  return cleaned.startsWith('bot') ? cleaned.slice(3) : cleaned;
}

const BOT_TOKEN = normalizeToken(RAW_TOKEN);
const SOURCE_GROUP_ID = -1003645575289; // Nhóm duyệt hồ sơ
const MDM_GROUP_ID = -1004430700287; // Nhóm MDM
const ICLOUD_GROUP_ID = -1003472574391; // Nhóm iCloud
// ======================================

const PENDING_FILE = path.join(__dirname, 'pending_review.json');
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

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

    const sourceEntries = raw.pending && typeof raw.pending === 'object' ? raw.pending : raw;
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
    console.error('❌ Lỗi đọc pending_review.json:', err.message || err);
    return { pending: new Map(), handledIds: new Set() };
  }
}

let writeQueue = Promise.resolve();
function saveStateAsync(pendingMap, handledSet) {
  const payload = {
    pending: Object.fromEntries(pendingMap.entries()),
    handledIds: Array.from(handledSet).slice(-1000),
  };
  writeQueue = writeQueue
    .then(() => fs.promises.writeFile(PENDING_FILE, JSON.stringify(payload, null, 2), 'utf8'))
    .catch((err) => console.error('❌ Lỗi ghi pending_review.json:', err.message || err));
  return writeQueue;
}

function getErrorReason(err) {
  return (
    err?.cause?.code ||
    err?.code ||
    err?.response?.description ||
    err?.message ||
    'Unknown error'
  );
}

async function retryTelegram(fn, retries = 3, delayMs = 1500) {
  let lastErr;
  for (let i = 0; i < retries; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const msg = String(err?.message || '');
      const statusCode = err?.response?.error_code;
      if ([400, 401, 403, 404].includes(statusCode) || /\b40[0134]:/.test(msg)) {
        throw err;
      }
      if (i < retries - 1) {
        await new Promise((resolve) => setTimeout(resolve, delayMs * (i + 1)));
      }
    }
  }
  throw lastErr;
}

const bot = new Telegraf(BOT_TOKEN, {
  telegram: { webhookReply: false },
});
let botStarted = false;

const { pending: pendingReview, handledIds } = loadState();
saveStateAsync(pendingReview, handledIds);

bot.catch((err, ctx) => {
  console.error(
    `❌ Lỗi Telegraf (${ctx && ctx.updateType ? ctx.updateType : 'unknown'}):`,
    getErrorReason(err)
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
  if (!Array.isArray(photoIds) || !photoIds.length) return;
  await Promise.all(
    photoIds.map((photoId) =>
      ctx.telegram.deleteMessage(SOURCE_GROUP_ID, photoId).catch(() => {})
    )
  );
}

function claimOnce(sourceMessageId) {
  if (handledIds.has(sourceMessageId)) return null;
  const reviewData = pendingReview.get(sourceMessageId);
  if (!reviewData) return null;

  handledIds.add(sourceMessageId);
  pendingReview.delete(sourceMessageId);
  saveStateAsync(pendingReview, handledIds);
  return reviewData;
}

function releaseClaim(sourceMessageId, reviewData) {
  handledIds.delete(sourceMessageId);
  pendingReview.set(sourceMessageId, reviewData);
  saveStateAsync(pendingReview, handledIds);
}

function buildLoanMessage(data = {}) {
  let categoryText = String(data.category || '').trim().toUpperCase();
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
      `\nGiá trị máy : ${data.device_value || ''} VNĐ\n` +
      `Trả trước : ${data.prepaid_amount || ''} VNĐ\n` +
      `Tên cửa hàng : ${data.store_name || ''}\n` +
      `Số điện thoại cửa hàng : ${data.store_phone || ''}\n` +
      `Địa chỉ cửa hàng : ${data.store_address || ''}\n` +
      `Số tiền vay + tháng : ${data.loan_info || ''}\n` +
      `Góp hàng tháng: ${data.monthly_payment || ''}`;
  } else {
    if (data.vtd_type === 'icloud') {
      message +=
        `\nMáy chủ : ${data.server || ''}\n` +
        `CTV : ${data.staff || ''}`;
    } else if (data.vtd_type === 'store') {
      message +=
        `\nTên cửa hàng : ${data.store_name || ''}\n` +
        `Số điện thoại cửa hàng : ${data.store_phone || ''}\n` +
        `Địa chỉ cửa hàng : ${data.store_address || ''}`;
    }

    message +=
      `\nSố tiền vay + tháng : ${data.loan_info || ''}\n` +
      `Góp hàng tháng: ${data.monthly_payment || ''}`;
  }

  return message;
}

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

// Phục vụ index.html nếu nằm cùng thư mục gốc
app.get('/', (req, res, next) => {
  const rootIndex = path.join(__dirname, 'index.html');
  const publicIndex = path.join(__dirname, 'public', 'index.html');
  if (fs.existsSync(publicIndex)) return res.sendFile(publicIndex);
  if (fs.existsSync(rootIndex)) return res.sendFile(rootIndex);
  next();
});

app.post(
  '/api/submit-form',
  upload.fields([
    { name: 'cccd_front', maxCount: 1 },
    { name: 'cccd_back', maxCount: 1 },
    { name: 'portrait', maxCount: 1 },
  ]),
  async (req, res) => {
    try {
      if (!BOT_TOKEN) {
        return res.status(500).json({ success: false, message: 'Thiếu TELEGRAM_BOT_TOKEN' });
      }

      const data = req.body || {};
      const files = req.files || {};
      const message = buildLoanMessage(data);

      // 1. Gửi tin nhắn hồ sơ kèm nút tạm, sau đó cập nhật đúng message_id thật
      const sentMsg = await retryTelegram(() =>
        bot.telegram.sendMessage(
          SOURCE_GROUP_ID,
          message,
          buildDecisionKeyboard('pending')
        )
      );
      const rootMsgId = sentMsg.message_id;

      await retryTelegram(() =>
        bot.telegram.editMessageReplyMarkup(
          SOURCE_GROUP_ID,
          rootMsgId,
          undefined,
          buildDecisionKeyboard(rootMsgId).reply_markup
        )
      ).catch(() => {});

      // 2. Gửi lần lượt từng ảnh để tránh nghẽn băng thông/kết nối lên Telegram
      const photoJobs = [
        { fileArr: files.cccd_front, caption: `🪪 CCCD Trước - ${data.fullname || ''}` },
        { fileArr: files.cccd_back, caption: `🪪 CCCD Sau - ${data.fullname || ''}` },
        { fileArr: files.portrait, caption: `👤 Chân Dung - ${data.fullname || ''}` },
      ].filter((item) => item.fileArr && item.fileArr[0] && item.fileArr[0].buffer);

      const photoMsgIds = [];
      for (const item of photoJobs) {
        const sentPhoto = await retryTelegram(() =>
          bot.telegram.sendPhoto(
            SOURCE_GROUP_ID,
            {
              source: item.fileArr[0].buffer,
              filename: item.fileArr[0].originalname || 'image.jpg',
            },
            { caption: item.caption }
          )
        );
        if (sentPhoto && sentPhoto.message_id) {
          photoMsgIds.push(sentPhoto.message_id);
        }
      }

      pendingReview.set(rootMsgId, {
        sourceMessageId: rootMsgId,
        photoIds: photoMsgIds,
        category: data.category || '',
        vtdType: data.vtd_type || '',
        rawText: message,
        createdAt: Date.now(),
      });
      await saveStateAsync(pendingReview, handledIds);

      return res.json({ success: true, message: 'Gửi hồ sơ thành công!' });
    } catch (error) {
      const reason = getErrorReason(error);
      console.error('❌ Lỗi gửi hồ sơ:', reason);
      return res.status(500).json({ success: false, message: reason });
    }
  }
);

// Duyệt hồ sơ: chỉ chuyển tin nhắn văn bản sang nhóm đích, không kèm ảnh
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
    const targetLabel = targetGroupId === ICLOUD_GROUP_ID ? 'nhóm iCloud' : 'nhóm MDM';

    await retryTelegram(() =>
      ctx.telegram.forwardMessage(targetGroupId, SOURCE_GROUP_ID, sourceMessageId)
    );

    await ctx.editMessageText(
      `${reviewData.rawText}\n\n✅ ĐÃ DUYỆT và chuyển sang ${targetLabel} (không kèm ảnh).`
    );
    await ctx.answerCbQuery(`Đã duyệt -> ${targetLabel}!`).catch(() => {});
  } catch (err) {
    releaseClaim(sourceMessageId, reviewData);
    console.error('❌ Lỗi duyệt hồ sơ:', getErrorReason(err));
    await ctx
      .answerCbQuery('Có lỗi xảy ra, kiểm tra log hệ thống!', { show_alert: true })
      .catch(() => {});
  }
});

// Không duyệt hồ sơ: xóa ảnh đính kèm và cập nhật trạng thái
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
    await ctx.editMessageText(`${reviewData.rawText}\n\n❌ KHÔNG DUYỆT hồ sơ.`);
    await ctx.answerCbQuery('Đã từ chối hồ sơ!').catch(() => {});
  } catch (err) {
    releaseClaim(sourceMessageId, reviewData);
    console.error('❌ Lỗi không duyệt hồ sơ:', getErrorReason(err));
    await ctx
      .answerCbQuery('Có lỗi xảy ra, kiểm tra log hệ thống!', { show_alert: true })
      .catch(() => {});
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚀 Hệ thống Backend và Bot đang chạy tại: http://localhost:${PORT}`);
});

async function startBotLoop() {
  if (!BOT_TOKEN) {
    console.error('❌ Thiếu TELEGRAM_BOT_TOKEN');
    return;
  }

  while (!botStarted) {
    try {
      await bot.telegram.deleteWebhook({ drop_pending_updates: false });
      await bot.launch({ dropPendingUpdates: false });
      botStarted = true;
      console.log('🤖 Bot Telegram đã khởi động thành công');
      return;
    } catch (err) {
      botStarted = false;
      console.error('❌ Lỗi khởi động Bot Telegram:', getErrorReason(err));
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
}

startBotLoop();

function safeStop(signal) {
  if (!botStarted) return;
  botStarted = false;
  try {
    bot.stop(signal);
  } catch (_) {}
}

process.once('SIGINT', () => safeStop('SIGINT'));
process.once('SIGTERM', () => safeStop('SIGTERM'));
