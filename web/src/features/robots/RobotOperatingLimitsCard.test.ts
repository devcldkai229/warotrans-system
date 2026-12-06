import { describe, expect, it } from 'vitest'
import { clampInput, limitsText, speedCeiling } from './RobotOperatingLimitsCard'

describe('speedCeiling', () => {
  it('is the fleet 0.4 m/s unless the robot has a lower one (RBT-002 0.30)', () => {
    expect(speedCeiling({})).toBe(0.4)
    expect(speedCeiling({ maxSpeedLimitMps: 0.3 })).toBe(0.3)
    expect(speedCeiling({ maxSpeedLimitMps: 0.9 })).toBe(0.4)
    expect(clampInput('0.35', speedCeiling({ maxSpeedLimitMps: 0.3 }))).toBe('0.3')
  })
})

describe('limitsText', () => {
  it('names the fleet default and the robot speed when nothing is set', () => {
    expect(limitsText({ minDispatchBatteryPercent: null, maxSpeedMps: null })).toContain('fleet default')
  })
  it('shows the robot own limits', () => {
    const text = limitsText({ minDispatchBatteryPercent: 40, maxSpeedMps: 0.25 })
    expect(text).toContain('40 %')
    expect(text).toContain('0.25 m/s')
  })
})

describe('clampInput', () => {
  it('never lets a negative or a figure above the limit in', () => {
    expect(clampInput('-0.3', 0.4)).toBe('0.3')
    expect(clampInput('0.55', 0.4)).toBe('0.4')
    expect(clampInput('0.35', 0.4)).toBe('0.35')
    expect(clampInput('-20', 95)).toBe('20')
    expect(clampInput('120', 95)).toBe('95')
    expect(clampInput('', 95)).toBe('')
  })
})
