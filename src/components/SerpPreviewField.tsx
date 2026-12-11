'use client'

import React from 'react'
import { useDocumentInfo, useFormFields } from '@payloadcms/ui'
import { useAnalysisConfig } from '../hooks/useAnalysisConfig.js'
import { buildDocPath } from '../helpers/docUrl.js'
import { SerpPreview, type SerpPreviewProps } from './SerpPreview.js'
import { withSeoErrorBoundary } from './withSeoErrorBoundary.js'

const asText = (value: unknown): string => (typeof value === 'string' ? value : '')

/**
 * `SerpPreview` wired to the document being edited. Payload mounts the UI field
 * without the preview's props, so they are read from the form and the config.
 */
function SerpPreviewFieldInner(props: SerpPreviewProps) {
  const form = useFormFields(([fields]) => ({
    title: fields['meta.title']?.value,
    description: fields['meta.description']?.value,
    slug: fields.slug?.value,
  }))
  const { collectionSlug } = useDocumentInfo()
  const { config, previewUrl } = useAnalysisConfig()

  const path = buildDocPath(asText(form?.slug), collectionSlug, config.collectionRoutes)
  const host = previewUrl || (typeof window !== 'undefined' ? window.location.host : '')

  return (
    <SerpPreview
      metaTitle={props.metaTitle ?? asText(form?.title)}
      metaDescription={props.metaDescription ?? asText(form?.description)}
      slug={props.slug ?? path.replace(/^\//, '')}
      hostname={props.hostname ?? host}
      favicon={props.favicon}
      thresholds={config.thresholds}
    />
  )
}

export const SerpPreviewField = withSeoErrorBoundary(SerpPreviewFieldInner, {
  viewName: 'SerpPreviewField',
})

export default SerpPreviewField
