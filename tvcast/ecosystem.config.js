/**
 * pm2 config for the PanelCast signaling server.
 *
 * Separate pm2 app entry from the main StrideShow process so
 * restarting one never affects the other.
 *
 *   cd tvcast && pm2 start ecosystem.config.js && pm2 save
 */
const fs = require('fs');
const path = require('path');

/**
 * TURN credentials are read from tvcast/turn.env (gitignored) so the secret
 * never lands in the repo. Format: KEY=VALUE per line. Absent file = STUN only.
 */
function turnEnv() {
  const out = {};
  try {
    for (const line of fs.readFileSync(path.join(__dirname, 'turn.env'), 'utf8').split('\n')) {
      const m = line.match(/^\s*(PANELCAST_TURN_[A-Z]+)\s*=\s*(.*?)\s*$/);
      if (m) out[m[1]] = m[2];
    }
  } catch (_) { /* no TURN configured */ }
  return out;
}

module.exports = {
  apps: [
    {
      name: 'panelcast',
      script: 'signaling/server.js',
      cwd: __dirname,
      instances: 1,
      // Must stay 'fork': rooms live in memory, so cluster workers would each
      // hold a different set of rooms and pairing would fail intermittently.
      exec_mode: 'fork',
      watch: false,
      // Small footprint; restart if it ever leaks past this.
      max_memory_restart: '200M',
      env: {
        NODE_ENV: 'production',
        PANELCAST_PORT: 3100,
        PANELCAST_HOST: '127.0.0.1',
        PANELCAST_PUBLIC_BASE: 'https://www.strideshow.com/panelcast',
        // coturn runs on this box as a systemd service (see docs/DEPLOY.md).
        ...turnEnv(),
      },
      out_file: 'logs/panelcast-out.log',
      error_file: 'logs/panelcast-err.log',
      merge_logs: true,
      time: true,
      autorestart: true,
      restart_delay: 2000,
    },
  ],
};
