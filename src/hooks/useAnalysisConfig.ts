'use client'

import { useEffect, useState } from 'react'
import { useConfig } from '@payloadcms/ui'
import type { AnalysisConfigResponse } from '../endpoints/analysisConfig.js'

const DEFAULTS: AnalysisConfigResponse = { config: {}, previewUrl: '' }

// Shares one request between the components of an edit screen. Nothing is kept
// once it settles, so settings saved in between are picked up on the next screen.
const inFlight = new Map<string, Promise<AnalysisConfigResponse>>()

function load(url: string): Promise<AnalysisConfigResponse> {
  let request = inFlight.get(url)
  if (!request) {
    request = fetch(url, { credentials: 'include' })
      .then((res) => (res.ok ? (res.json() as Promise<AnalysisConfigResponse>) : DEFAULTS))
      .then((body) => (body?.config ? body : DEFAULTS))
      .catch(() => DEFAULTS)
      .finally(() => inFlight.delete(url))
    inFlight.set(url, request)
  }
  return request
}

/**
 * Analyzer configuration of the server. `loaded` is false until it is known;
 * outside the plugin's own config (no API path), the built-in defaults apply.
 */
export function useAnalysisConfig(): AnalysisConfigResponse & { loaded: boolean } {
  const custom = useConfig()?.config?.admin?.custom as
    | { seoAnalyzer?: { apiPath?: string } }
    | undefined
  const apiPath = custom?.seoAnalyzer?.apiPath
  const [state, setState] = useState<AnalysisConfigResponse | null>(null)

  useEffect(() => {
    if (!apiPath) return
    let active = true
    void load(`${apiPath}/analysis-config`).then((body) => {
      if (active) setState(body)
    })
    return () => {
      active = false
    }
  }, [apiPath])

  return { ...(state ?? DEFAULTS), loaded: !apiPath || state !== null }
}
