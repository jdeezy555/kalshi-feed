// PM2 config — start with:  pm2 start ecosystem.config.js && pm2 save
module.exports = {
  apps: [
    {
      name: 'kalshi-feed',
      script: './kalshi-feed.js',
      cwd: __dirname,
      autorestart: true,
      max_restarts: 50,
      restart_delay: 30000,
      time: true,
    },
    {
      // College basketball scores/box-score collector. cron_restart, not
      // autorestart, so it never competes with kalshi-feed's own loop.
      // Machine tz is America/New_York (confirmed via timedatectl), so this
      // cron string is already in ET — no UTC conversion needed.
      // Wakes 8x/day (6:15/6:45/12:15/12:45/16:15/16:45/23:15/23:45) because
      // standard cron can't pair distinct minutes to distinct hours in one
      // expression; the script itself no-ops unless the ET clock reads
      // 06:15, 12:15, 16:15 or 23:45 (see SCHEDULED_ET_TIMES in
      // scores-collector.js), so only 4 of these 8 wake-ups do real work.
      name: 'scores-collector',
      script: './scores-collector.js',
      cwd: __dirname,
      autorestart: false,
      cron_restart: '15,45 6,12,16,23 * * *',
      time: true,
    },
    {
      // NHL games/stats + Kalshi NHL market collector. cron_restart, not
      // autorestart — one run/day is enough since it only needs to pick up
      // games that finished since yesterday. Machine tz is America/New_York
      // (confirmed via timedatectl), so this cron string is already in ET.
      // 8am ET is safely after even the latest West-coast games (~1-2am ET)
      // have gone final. The script itself also gates on SCHEDULED_ET_TIME
      // in nhl-collector.js, so a stray extra PM2 wake-up would no-op.
      name: 'nhl-collector',
      script: './nhl-collector.js',
      cwd: __dirname,
      autorestart: false,
      cron_restart: '0 8 * * *',
      time: true,
    },
  ],
};
