import { defineConfig } from '@zbc/infra'

export default defineConfig({
  project: 'zbc',
  environments: ['production', 'preview'],
  keyBroker: { url: 'https://keys.zabaca.com' },
})
