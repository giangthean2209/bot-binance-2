module.exports = {
  apps: [{
    name: "bot-binance-server",
    script: "dist/index.js",
    cwd: "./server",
    env: { NODE_ENV: "production" }
  }]
}
