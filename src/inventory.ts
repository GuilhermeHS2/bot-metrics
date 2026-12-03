// What is installed for Claude Code, by name only: user and project skills and agents, plugins
// (enabled or not) and MCP server names. Read-only; never reads MCP values (env, headers, tokens).
// After brodesigns/orca-skill-usage (MIT), trimmed to names.
import { readdir, readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { mcpKey, type Inventory } from './loadout'

const MAX = 400
const MAX_PROJECTS = 200

async function json(path: string): Promise<Record<string, any>> {
  try {
    const v = JSON.parse(await readFile(path, 'utf8'))
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {}
  } catch {
    return {}
  }
}
const names = (dir: string) => readdir(dir).then((n) => n.filter((x) => !x.startsWith('.')).slice(0, MAX)).catch(() => [] as string[])
const keysOf = (o: unknown) => (o && typeof o === 'object' && !Array.isArray(o) ? Object.keys(o).slice(0, MAX) : [])

/** `claudeDir`: ~/.claude (or CLAUDE_CONFIG_DIR). `claudeJson`: the ~/.claude.json beside it. */
export async function scanInventory(claudeDir: string, claudeJson: string): Promise<Inventory> {
  const keys = new Set<string>()
  const plugins = new Map<string, boolean>()
  const scan = async (root: string) => {
    for (const s of await names(join(root, 'skills'))) keys.add('skill:' + s)
    for (const a of await names(join(root, 'agents'))) if (a.endsWith('.md')) keys.add('agent:' + a.slice(0, -3))
  }
  await scan(claudeDir)
  const installed = (await json(join(claudeDir, 'plugins', 'installed_plugins.json'))).plugins
  const enabled = (await json(join(claudeDir, 'settings.json'))).enabledPlugins ?? {}
  for (const key of keysOf(installed)) plugins.set(key.split('@')[0], plugins.get(key.split('@')[0]) || enabled[key] === true)
  const cfg = await json(claudeJson)
  for (const n of keysOf(cfg.mcpServers)) keys.add('mcp:' + mcpKey(n))
  for (const path of keysOf(cfg.projects).slice(0, MAX_PROJECTS)) {
    if (!isAbsolute(path)) continue
    for (const n of keysOf(cfg.projects[path]?.mcpServers)) keys.add('mcp:' + mcpKey(n))
    await scan(join(path, '.claude'))
    for (const n of keysOf((await json(join(path, '.mcp.json'))).mcpServers)) keys.add('mcp:' + mcpKey(n))
  }
  return { keys, plugins }
}
