# ResenderWA Complaint Relay Bot

A lightweight Baileys-based WhatsApp relay that listens for direct customer messages and forwards them to a designated technician group for follow-up.

## Features
- Uses the official [Baileys](https://github.com/WhiskeySockets/Baileys) Web API client
- Accepts messages from any 1:1 chat and relays them to a single group
- Prevents loops by ignoring group messages and the bot's own messages
- Logs activity via `pino`

## Requirements
- Node.js 18 or newer
- An active WhatsApp account dedicated to the bot

## Setup
1. Install dependencies (already done if `node_modules` exists):
   ```sh
   npm install
   ```
2. Copy `.env.example` to `.env` and set your technician group JID (format `<id>-<random>@g.us`).
   ```sh
   cp .env.example .env
   # edit .env to set TECH_GROUP_JID
   ```
3. Start the relay:
   ```sh
   npm start
   ```
4. Scan the QR code shown in the terminal with the WhatsApp account that will act as the bot. Keep the terminal running to continue forwarding messages.

## Notes
- Auth files are saved in the `auth/` directory. Keep them safe to avoid rescanning the QR each run.
- To reset the session, delete the `auth/` folder and restart the bot.
- Only text/caption content is forwarded by default. Extend `textFromMessage` in `src/index.js` to cover more message types if needed.
