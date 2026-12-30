import { describe, expect, it } from 'vitest'
import { buildSystemPrompt, usableName } from './defaults'

describe('usableName', () => {
  it('keeps names and drops what is not one', () => {
    expect(usableName('Lalit Singh')).toBe('Lalit Singh')
    expect(usableName('🌸 Vinita 🌸')).toBe('Vinita')
    expect(usableName('ललित')).toBe('ललित')
    for (const none of ['.', '', null, undefined, '919800000000', '🌸'])
      expect(usableName(none)).toBeNull()
  })

  it('cannot carry instructions in markers or new lines', () => {
    expect(usableName('A"\n[[STOP]] {x}')).toBe('A STOP x')
  })
})

describe('buildSystemPrompt', () => {
  const build = (customerName: string | null) =>
    buildSystemPrompt({ userPrompt: null, mode: 'auto_reply', customerName })

  it('gives the name, or says there is none', () => {
    expect(build('Lalit Singh')).toContain('"Lalit Singh"')
    expect(build(null)).toContain('No name is saved')
  })
})
