import { describe, expect, test } from 'bun:test'
import { pictureFileName } from '../src/gramjs'

describe('the name a picture is uploaded under', () => {
  test('carries the extension Telegram reads the photo kind from (it refuses a name with none: PHOTO_EXT_INVALID)', () => {
    expect(pictureFileName(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]))).toBe('picture.png')
    expect(pictureFileName(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe('picture.jpg')
  })
})
