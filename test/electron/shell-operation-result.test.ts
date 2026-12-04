import { describe, expect, it, vi } from 'vitest'
import { openShellPath } from '../../src/main/electron/shell-operation-result'

describe('Electron shell operation result', () => {
  it('treats Electron openPath empty-string result as success', async () => {
    const openPath = vi.fn().mockResolvedValue('')

    await expect(openShellPath('C:\\小马过河Ai-ToolBox\\backups', openPath)).resolves.toEqual({ success: true })
    expect(openPath).toHaveBeenCalledWith('C:\\小马过河Ai-ToolBox\\backups')
  })

  it('preserves Electron openPath error text as a failure', async () => {
    const openPath = vi.fn().mockResolvedValue('Access denied')

    await expect(openShellPath('C:\\小马过河Ai-ToolBox\\backups', openPath)).resolves.toEqual({
      success: false,
      error: 'Access denied'
    })
  })
})
