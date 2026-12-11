import { redirect } from 'next/navigation'

import { IS_MOBILE_APP } from '@/lib/mobile/config'
import { MobileStart } from './mobile-start'

export default function RootPage() {
  // The app has no server to redirect, so its start page does it.
  if (IS_MOBILE_APP) return <MobileStart />
  redirect('/inbox')
}
