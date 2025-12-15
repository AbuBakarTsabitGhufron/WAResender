require('dotenv').config();

const Pino = require('pino');
const qrcode = require('qrcode-terminal');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  downloadContentFromMessage,
} = require('@whiskeysockets/baileys');

const TECH_GROUP_JID = process.env.TECH_GROUP_JID;
if (!TECH_GROUP_JID || !TECH_GROUP_JID.endsWith('@g.us')) {
  throw new Error('TECH_GROUP_JID env var is required and must end with @g.us');
}

const logger = Pino({ level: process.env.LOG_LEVEL || 'info' });

const textFromMessage = (message) => {
  if (message.conversation) return message.conversation;
  if (message.extendedTextMessage?.text) return message.extendedTextMessage.text;
  if (message.imageMessage?.caption) return message.imageMessage.caption;
  if (message.videoMessage?.caption) return message.videoMessage.caption;
  if (message.buttonsResponseMessage?.selectedDisplayText) return message.buttonsResponseMessage.selectedDisplayText;
  if (message.listResponseMessage?.title) return message.listResponseMessage.title;
  return '';
};

// Extract user part from JID (handles jid:device and @lid variants)
const userFromJid = (jid) => {
  if (!jid) return '';
  const noSuffix = jid.split('@')[0];
  return noSuffix.split(':')[0];
};

// Resolve phone number via onWhatsApp; fallback to user part
const resolvePhoneNumber = async (sock, jid) => {
  const candidate = userFromJid(jid);
  try {
    const res = await sock.onWhatsApp(candidate);
    if (res && res[0] && res[0].jid) {
      return userFromJid(res[0].jid);
    }
  } catch (err) {
    // ignore
  }
  return candidate;
};

// Validate message format: must contain "Nama :", "Lokasi :", and "Detail keluhan :"
const isValidComplaint = (text) => {
  const lowerText = text.toLowerCase();
  return (
    lowerText.includes('nama :') ||
    lowerText.includes('nama:')
  ) && (
    lowerText.includes('lokasi :') ||
    lowerText.includes('lokasi:')
  ) && (
    lowerText.includes('detail keluhan :') ||
    lowerText.includes('detail keluhan:') ||
    lowerText.includes('keluhan :') ||
    lowerText.includes('keluhan:')
  );
};

// Keep track of recent valid complaints to attach following media
const lastComplaintByUser = new Map();

// Resolve display name with fallbacks
const resolveSenderName = (msg, phoneNumber) => {
  return msg.pushName || msg.verifiedBizName || phoneNumber || 'Pelanggan';
};

// Download and forward media to the technician group
const forwardMedia = async (sock, msg, senderName, phoneNumber, bodyText) => {
  const m = msg.message || {};
  const media = m.imageMessage || m.videoMessage || m.documentMessage;
  if (!media) return;

  const mediaType = m.imageMessage ? 'image' : m.videoMessage ? 'video' : 'document';
  const stream = await downloadContentFromMessage(media, mediaType);
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  const buffer = Buffer.concat(chunks);

  const header = `Lampiran keluhan dari ${senderName}`;
  const footer = `Nomor: ${phoneNumber}`;
  const caption = bodyText ? `${header}\n${footer}\n\n${bodyText}` : `${header}\n${footer}`;

  if (mediaType === 'image') {
    await sock.sendMessage(TECH_GROUP_JID, { image: buffer, caption });
  } else if (mediaType === 'video') {
    await sock.sendMessage(TECH_GROUP_JID, { video: buffer, caption });
  } else {
    await sock.sendMessage(TECH_GROUP_JID, {
      document: buffer,
      mimetype: media.mimetype || 'application/octet-stream',
      fileName: media.fileName || 'lampiran.pdf',
      caption,
    });
  }
};

async function startRelay() {
  const { state, saveCreds } = await useMultiFileAuthState('./auth');
  const sock = makeWASocket({
    auth: state,
    logger,
    browser: ['Complaints Relay', 'Chrome', '1.0.0'],
    generateHighQualityLinkPreview: false,
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.clear();
      console.log('Scan this QR:');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'open') {
      logger.info('WhatsApp connection established');
      return;
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      if (statusCode === DisconnectReason.loggedOut) {
        logger.error('Logged out from WhatsApp. Delete the auth folder and restart to re-link.');
        return;
      }
      logger.warn({ statusCode }, 'Connection closed. Reconnecting...');
      startRelay().catch((err) => logger.error({ err }, 'Failed to restart relay'));
    }
  });

  sock.ev.on('messages.upsert', async ({ messages }) => {
    for (const msg of messages) {
      if (!msg.message) continue;
      if (msg.key.fromMe) continue;

      const from = msg.key.remoteJid || '';
      if (!from || from.endsWith('@g.us')) continue; // ignore groups

      const body = textFromMessage(msg.message).trim();
      const hasMedia = !!(msg.message.imageMessage || msg.message.videoMessage || msg.message.documentMessage);
      const now = Date.now();

      const phoneNumber = await resolvePhoneNumber(sock, from);
      const senderName = resolveSenderName(msg, phoneNumber);

      const isComplaint = body && isValidComplaint(body);

      // Case 1: media with complaint caption -> send once with caption
      if (hasMedia && isComplaint) {
        try {
          await forwardMedia(sock, msg, senderName, phoneNumber, body);
          lastComplaintByUser.set(from, now);
          logger.info({ from, phoneNumber }, 'Forwarded complaint with attachment (single message)');
        } catch (err) {
          logger.error({ err, from }, 'Failed to forward attachment+caption');
        }
        continue; // already handled, avoid duplicate text send
      }

      // Case 2: text-only complaint -> send text
      if (!hasMedia && isComplaint) {
        const header = `Keluhan dari ${senderName}`;
        const footer = `Nomor: ${phoneNumber}`;
        const payload = `${header}\n${footer}\n\n${body}`;
        try {
          await sock.sendMessage(TECH_GROUP_JID, { text: payload });
          lastComplaintByUser.set(from, now);
          logger.info({ from, phoneNumber }, 'Forwarded customer complaint');
        } catch (err) {
          logger.error({ err, from }, 'Failed to forward message');
        }
      }

      // Case 3: media without valid caption but within window of last complaint -> forward media only
      if (hasMedia) {
        const lastTs = lastComplaintByUser.get(from);
        const withinWindow = lastTs && (now - lastTs) <= 10 * 60 * 1000;
        if (withinWindow) {
          try {
            await forwardMedia(sock, msg, senderName, phoneNumber, '');
            logger.info({ from, phoneNumber }, 'Forwarded attachment tied to recent complaint');
          } catch (err) {
            logger.error({ err, from }, 'Failed to forward attachment');
          }
        } else {
          logger.info({ from }, 'Skipped media: no recent valid complaint');
        }
      }

      // Non-complaint text is ignored silently
    }
  });
}

startRelay().catch((err) => {
  logger.error({ err }, 'Fatal error starting relay');
  process.exit(1);
});
