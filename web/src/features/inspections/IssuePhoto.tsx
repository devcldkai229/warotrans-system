import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { fetchIssuePhoto } from '@/shared/api/inspections'
import { t } from '@/shared/i18n'

/** A photo of an issue, loaded with the sign-in; a click opens it full size. */
export function IssuePhoto({ uri, label }: { uri: string; label: string }) {
  const photo = useQuery({ queryKey: ['issue-photo', uri], queryFn: () => fetchIssuePhoto(uri), staleTime: Infinity })
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    if (!photo.data) return
    const made = URL.createObjectURL(photo.data)
    setUrl(made)
    return () => URL.revokeObjectURL(made)
  }, [photo.data])

  if (photo.isError) return <span className="text-xs text-muted">{t('The photo could not be loaded.')}</span>
  if (!url) return <span className="block size-24 animate-pulse rounded-sm bg-container-high" aria-label={t('Loading…')} />
  return (
    <a href={url} target="_blank" rel="noreferrer" title={label}>
      <img src={url} alt={label} className="size-24 rounded-sm border border-outline-soft object-cover" />
    </a>
  )
}
