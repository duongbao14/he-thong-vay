try { require('dotenv').config(); } catch (e) {}
const dns = require('dns');
const https = require('https');
const express = require('express');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const { Telegraf, Markup } = require('telegraf');

// Ép Node.js v20 ưu tiên IPv4 để tránh lỗi kết nối Telegram
if (dns.setDefaultResultOrder) {
  dns.setDefaultResultOrder('ipv4first');
}

const app = express();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 }, // Tối đa 15MB / ảnh
});

// ====== CẤU HÌNH TOKEN & ID NHÓM ======
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '8785235098:AAHTBeFBXX8OJSYPK6h-bby68adAMTf7f9o';
const SOURCE_GROUP_ID = -1003645575289; // Nhóm duyệt hồ sơ

const MDM_GROUP_ID = -1004430700287; // Nhóm MDM
const ICLOUD_GROUP_ID = -1003472574391; // Nhóm iCloud

const TELEGRAM_API_ROOT = process.env.TELEGRAM_API_ROOT || '';
// ======================================

const PENDING_FILE = path.join(__dirname, 'pending_review.json');
const MAX_AGE_MS = 24 * 60 * 60 * 1000; // Tự dọn dữ liệu sau 24h

function loadState() {
  try {
    if (!fs.existsSync(PENDING_FILE)) {
      return { pending: new Map(), handledIds: new Set() };
    }
    const raw = JSON.parse(fs.readFileSync(PENDING_FILE, 'utf8'));
    const now = Date.now();
    const pending = new Map();
    const handledIds = new Set(Array.isArray(raw.handledIds) ? raw.handledIds.map(Number) : []);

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
    fs.writeFileSync(PENDING_FILE, JSON.stringify(payload, null, 2), 'utf8');
  } catch (err) {
    console.error('❌ Lỗi ghi pending_review.json:', err.message);
  }
}

// Khởi tạo Bot ép IPv4 + hỗ trợ Proxy Cloudflare Worker
const ipv4Agent = new https.Agent({ family: 4, keepAlive: true });
const telegramOptions = { agent: ipv4Agent };
if (TELEGRAM_API_ROOT) {
  telegramOptions.apiRoot = TELEGRAM_API_ROOT.replace(/\/+$/, '');
}

const bot = new Telegraf(BOT_TOKEN, { telegram: telegramOptions });
let isBotRunning = false;

const { pending: pendingReview, handledIds } = loadState();
saveState(pendingReview, handledIds);

bot.catch((err, ctx) => {
  console.error(`❌ Lỗi Telegraf (${ctx ? ctx.updateType : 'unknown'}):`, err.message || err);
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

// Khóa cứng mỗi hồ sơ chỉ xử lý đúng 1 lần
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

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Tự động phục vụ file giao diện dù để trong thư mục public/ hay thư mục gốc
const publicDir = path.join(__dirname, 'public');
app.use(express.static(publicDir));
app.get('/', (req, res) => {
  const publicIndex = path.join(publicDir, 'index.html');
  const rootIndex = path.join(__dirname, 'index.html');
  if (fs.existsSync(publicIndex)) return res.sendFile(publicIndex);
  if (fs.existsSync(rootIndex)) return res.sendFile(rootIndex);
  res.status(404).send('Không tìm thấy file index.html');
});

// API Nhận hồ sơ từ trang Web gửi lên và tạo 2 nút: Duyệt / Không duyệt
app.post(
  '/api/submit-form',
  (req, res, next) => {
    upload.fields([
      { name: 'cccd_front', maxCount: 1 },
      { name: 'cccd_back', maxCount: 1 },
      { name: 'portrait', maxCount: 1 },
    ])(req, res, (err) => {
      if (err) {
        return res.status(400).json({ success: false, message: 'Lỗi tải ảnh lên: ' + err.message });
      }
      next();
    });
  },
  async (req, res) => {
    try {
      const data = req.body || {};
      const files = req.files || {};

      let categoryText = (data.category || '').toUpperCase();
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
        `Link fb người thân 1 : ${data.fb_nt1 || ''}\n` +
        `Link fb người thân 2 : ${data.fb_nt2 || ''}\n` +
        `Loại máy : ${data.device_type || ''}\n` +
        `Dung lượng máy : ${data.device_storage || ''}\n` +
        `IMEI 1 : ${data.imei1 || ''}\n` +
        `IMEI 2 : ${data.imei2 || ''}\n` +
        `Seri máy : ${data.seri || ''}`;

      if (data.category === 'Trả Góp Máy') {
        message +=
          `\nGiá trị máy : ${data.device_value || ''} VNĐ\n` +
          `Trả trước : ${data.prepaid_amount || ''} VNĐ\n` +
          `Giữ CCCD khách : ${data.keep_cccd || ''}\n` +
          `Tên cửa hàng : ${data.store_name || ''}\n` +
          `Số điện thoại cửa hàng : ${data.store_phone || ''}\n` +
          `Địa chỉ cửa hàng : ${data.store_address || ''}\n` +
          `Số tiền vay + tháng : ${data.loan_info || ''}\n` +
          `Góp hàng tháng: ${data.monthly_payment || ''}`;
      } else {
        if (data.vtd_type === 'icloud') {
          message +=
            `\nGiữ CCCD khách : ${data.keep_cccd || ''}\n` +
            `Máy chủ : ${data.server || ''}\n` +
            `CTV : ${data.staff || ''}`;
        } else if (data.vtd_type === 'store') {
          message +=
            `\nGiữ CCCD khách : ${data.keep_cccd || ''}\n` +
            `Tên cửa hàng : ${data.store_name || ''}\n` +
            `Số điện thoại cửa hàng : ${data.store_phone || ''}\n` +
            `Địa chỉ cửa hàng : ${data.store_address || ''}`;
        } else {
          message += `\nGiữ CCCD khách : ${data.keep_cccd || ''}`;
        }

        message +=
          `\nSố tiền vay + tháng : ${data.loan_info || ''}\n` +
          `Góp hàng tháng: ${data.monthly_payment || ''}`;
      }

      // 1. Gửi tin nhắn văn bản kèm đúng 2 nút: Duyệt / Không duyệt
      const sentMsg = await bot.telegram.sendMessage(
        SOURCE_GROUP_ID,
        message,
        buildDecisionKeyboard('pending')
      );
      const rootMsgId = sentMsg.message_id;

      // Gắn đúng rootMsgId vào 2 nút
      await bot.telegram.editMessageReplyMarkup(
        SOURCE_GROUP_ID,
        rootMsgId,
        undefined,
        buildDecisionKeyboard(rootMsgId).reply_markup
      );

      // 2. Gửi ảnh đính kèm lên nhóm duyệt và lưu lại ID
      const photoMsgIds = [];
      const sendPhotoField = async (fileArr, caption) => {
        if (fileArr && fileArr[0]) {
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

      await sendPhotoField(files.cccd_front, `🪪 CCCD Trước - ${data.fullname || ''}`);
      await sendPhotoField(files.cccd_back, `🪪 CCCD Sau - ${data.fullname || ''}`);
      await sendPhotoField(files.portrait, `👤 Chân Dung - ${data.fullname || ''}`);

      pendingReview.set(rootMsgId, {
        sourceMessageId: rootMsgId,
        photoIds: photoMsgIds,
        category: data.category || '',
        vtdType: data.vtd_type || '',
        rawText: message,
        createdAt: Date.now(),
      });
      saveState(pendingReview, handledIds);

      res.json({ success: true, message: 'Gửi hồ sơ thành công!' });
    } catch (error) {
      console.error('❌ Lỗi xử lý gửi form:', error.message || error);
      res.status(500).json({ success: false, message: error.message || 'Lỗi kết nối máy chủ Telegram' });
    }
  }
);

// Xử lý khi bấm nút ✅ Duyệt (chuyển kèm 3 ảnh sang nhóm đích -> xóa sạch trên nhóm duyệt)
bot.action(/^approve_(\d+)$/, async (ctx) => {
  const sourceMessageId = Number(ctx.match[1]);
  const reviewData = claimOnce(sourceMessageId);

  if (!reviewData) {
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
    await ctx.answerCbQuery('Hồ sơ này đã được xử lý trước đó!', { show_alert: true });
    return;
  }

  try {
    const targetGroupId = resolveTargetGroupId(reviewData);
    const targetLabel = targetGroupId === ICLOUD_GROUP_ID ? 'nhóm iCloud' : 'nhóm MDM';

    // 1. Chuyển tin nhắn văn bản + toàn bộ ảnh sang nhóm đích
    await ctx.telegram.forwardMessage(targetGroupId, SOURCE_GROUP_ID, sourceMessageId);
    for (const photoId of reviewData.photoIds || []) {
      await ctx.telegram.forwardMessage(targetGroupId, SOURCE_GROUP_ID, photoId).catch(() => {});
    }

    // 2. Xóa sạch tin nhắn hồ sơ và 3 ảnh trên nhóm duyệt
    await cleanupPhotos(ctx, reviewData.photoIds);
    await ctx.telegram.deleteMessage(SOURCE_GROUP_ID, sourceMessageId).catch(() => {});

    await ctx.answerCbQuery(`Đã duyệt -> ${targetLabel} và xóa khỏi nhóm duyệt!`);
  } catch (err) {
    releaseClaim(sourceMessageId, reviewData);
    console.error('❌ Lỗi duyệt hồ sơ:', err.message);
    await ctx.answerCbQuery('Có lỗi xảy ra, xem terminal!', { show_alert: true });
  }
});

// Xử lý khi bấm nút ❌ Không duyệt (chỉ dùng 1 lần)
bot.action(/^reject_(\d+)$/, async (ctx) => {
  const sourceMessageId = Number(ctx.match[1]);
  const reviewData = claimOnce(sourceMessageId);

  if (!reviewData) {
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
    await ctx.answerCbQuery('Hồ sơ này đã được xử lý trước đó!', { show_alert: true });
    return;
  }

  try {
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
    await cleanupPhotos(ctx, reviewData.photoIds);
    await ctx.editMessageText(`${reviewData.rawText}\n\n❌ KHÔNG DUYỆT hồ sơ.`);
    await ctx.answerCbQuery('Đã từ chối hồ sơ!');
  } catch (err) {
    releaseClaim(sourceMessageId, reviewData);
    console.error('❌ Lỗi không duyệt hồ sơ:', err.message);
    await ctx.answerCbQuery('Có lỗi xảy ra!', { show_alert: true });
  }
});

bot.launch()
  .then(() => {
    isBotRunning = true;
    console.log('🤖 Bot Telegram đã khởi động thành công');
  })
  .catch((err) => {
    console.error('❌ Lỗi khởi động Bot Telegram:', err.message || err);
  });

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚀 Hệ thống Backend và Bot đang chạy tại: http://localhost:${PORT}`);
});

function gracefulStop(signal) {
  if (isBotRunning) {
    try { bot.stop(signal); } catch (e) {}
  }
  process.exit(0);
}

process.once('SIGINT', () => gracefulStop('SIGINT'));
process.once('SIGTERM', () => gracefulStop('SIGTERM'));
