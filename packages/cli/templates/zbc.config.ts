import { defineConfig } from './packages/infra/src/index'

export default defineConfig({
  project: '{{PROJECT_NAME}}',
  environments: ['production', 'preview'],
})
