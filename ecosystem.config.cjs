// pm2 start ecosystem.config.cjs
module.exports = {
  apps: [
    {
      name: "filinko",
      script: "bun",
      args: "run src/index.ts",
      interpreter: "none",
      cwd: __dirname, // Bun فایل .env را از همین پوشه می‌خواند
      kill_timeout: 8000,
    },
  ],
};
