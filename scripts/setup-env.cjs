const fs = require('fs')
const crypto = require('crypto')
if (fs.existsSync('.env')) {
  console.log('Using existing .env without changes.')
  process.exit(0)
}
const pair = crypto.generateKeyPairSync('ed25519')
const settings = {
  JWT_PRIVATE_KEY_B64: pair.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
  JWT_PUBLIC_KEY_B64: pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
  TOTP_ENCRYPTION_KEY_B64: crypto.randomBytes(32).toString('base64'),
  GOOGLE_CLIENT_ID: 'local-password-only'
}
if (fs.existsSync('/var/run/docker.sock')) {
  settings.DOCKER_SOCKET_GID = fs.statSync('/var/run/docker.sock').gid
}
const config = fs.readFileSync('.env.example', 'utf8')
  .replace(/^([A-Z0-9_]+)=([^\r\n]*)/gm, (line, key) => {
    if (key in settings) return key + '=' + settings[key]
    if (/_(PASSWORD|TOKEN)$/.test(key)) return key + '=' + crypto.randomBytes(32).toString('hex')
    return line
  })
fs.writeFileSync('.env', config, { flag: 'wx', mode: 0o600 })
console.log('Created local .env for email and password sign-in.')
