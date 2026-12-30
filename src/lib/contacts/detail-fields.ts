import type { CustomField } from '@/types'

/** The choices of a select field, or none for a free-text one. */
export function fieldOptions(field: Pick<CustomField, 'field_type' | 'field_options'>): string[] {
  const options = field.field_options?.options
  return field.field_type === 'select' && Array.isArray(options) ? options.map(String) : []
}

export const isSalonField = (name: string) => /\b(salon|spa)\b/i.test(name)
const isCityField = (name: string) => /\bcity\b/i.test(name)

/** Salon and city first, since those tell customers apart. */
export function orderDetailFields<T extends Pick<CustomField, 'field_name' | 'created_at'>>(
  fields: readonly T[],
): T[] {
  const rank = (f: T) => (isSalonField(f.field_name) ? 0 : isCityField(f.field_name) ? 1 : 2)
  return [...fields].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      a.created_at.localeCompare(b.created_at) ||
      a.field_name.localeCompare(b.field_name),
  )
}
