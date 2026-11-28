import { create } from 'zustand'

export interface WorkspaceNotice {
  scope: 'connection' | 'components'
  title: string
  message: string
  status: 'success' | 'error' | 'partial'
}
let sequence = 0
export const useWorkspaceNoticeStore = create<{
  notice: (WorkspaceNotice & { id: number }) | null
  show: (notice: WorkspaceNotice) => void
  dismiss: (id: number) => void
}>(set => ({
  notice: null,
  show: notice => set(state => {
    const old = state.notice
    if (old && old.scope === notice.scope && old.title === notice.title && old.message === notice.message && old.status === notice.status) return state
    return { notice: { ...notice, id: ++sequence } }
  }),
  dismiss: id => set(state => state.notice?.id === id ? { notice: null } : state),
}))
