import { defineConfig } from '@zbc/infra'

export default defineConfig({
  project: 'zbc',
  environments: ['production', 'preview'],
  // The broker also holds the Cloudflare root token: a module that mints with
  // CLOUDFLARE_ROOT_TOKEN has the broker make the call.
  keyBroker: { url: 'https://keys.zabaca.com', rootToken: 'CLOUDFLARE_ROOT_TOKEN' },
})
