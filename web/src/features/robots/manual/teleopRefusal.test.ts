import { describe, expect, it } from 'vitest'
import { ApiError } from '@/shared/api/client'
import { isRefusal } from './useTeleopLoop'

describe('a refused drive command', () => {
  it('stops the stream when the server said no, and goes on after a network failure', () => {
    const refused = (status: number) => isRefusal(new ApiError(status, null, 'x'))
    expect([400, 401, 403, 404, 409].map(refused)).toEqual([true, true, true, true, true])
    expect(refused(500)).toBe(false)
    expect(isRefusal(new TypeError('Failed to fetch'))).toBe(false)
  })
})
