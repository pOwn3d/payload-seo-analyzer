/**
 * Browser side of PATCH /apply-fields. Throws with the server's message on a
 * refusal, so no caller can report a write that did not happen.
 */
export async function applyDocFields(
  collection: string,
  id: string | number,
  data: Record<string, unknown>,
): Promise<{ savedAsDraft: boolean }> {
  const res = await fetch('/api/seo-plugin/apply-fields', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ collection, id, data }),
  })
  const json = (await res.json().catch(() => null)) as {
    savedAsDraft?: boolean
    error?: string
    errors?: Array<{ message?: string }>
  } | null
  if (!res.ok) throw new Error(json?.error || json?.errors?.[0]?.message || `HTTP ${res.status}`)
  return { savedAsDraft: json?.savedAsDraft === true }
}
