import { describe, expect, it } from 'vitest'
import { playbackUrl, retryDelayMs } from './CameraPlayer'

describe('the video comes back by itself', () => {
  it('waits longer after each failure, never more than half a minute', () => {
    expect([1, 2, 3, 4, 5, 50].map(retryDelayMs)).toEqual([2000, 4000, 8000, 16000, 30000, 30000])
  })

  it('keeps a CloudFront address as it is', () => {
    expect(playbackUrl('https://media.example/processed/x/master.m3u8')).toBe('https://media.example/processed/x/master.m3u8')
  })
})
