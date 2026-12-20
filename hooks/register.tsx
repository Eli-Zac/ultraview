import type { Register } from 'claude-code'

import { installAccounts, startAccounts } from './accounts'
import { installAgents, startAgents, watchAgent } from './agents'
import { installBuilds, startBuilds } from './builds'
import { startDiff } from './diff'
import type { StepWatch } from './shared'
import { installTokens, startTokens, watchTokens } from './tokens'
import { installEvents } from './events'
import { installStop, installWeb, startWeb } from './web'

// Every part of the dashboard keeps its own pane in the terminal, and all of
// them show together on the web page. A mod hooks an event once without a
// matcher, so the events more than one part needs are hooked here.
export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    startDiff(e.cwd)
    await startAgents($)
    await startTokens($)
    await startAccounts($)
    await startBuilds($)
    await startWeb($)
    return result
  })

  on('turn.step', async function* ($, e, next) {
    const watches = [await watchTokens($, e), await watchAgent($, e)].filter((w): w is StepWatch => !!w)
    const stream = next(e)
    try {
      for await (const chunk of stream) {
        for (const w of watches) await w.chunk?.(chunk)
        yield chunk
      }
    } finally {
      for (const w of watches) w.close?.()
    }
    const result = await stream.result
    for (const w of watches) await w.end?.(result)
    return result
  })

  installTokens(on)
  installAccounts(on)
  installAgents(on)
  installBuilds(on)
  installEvents(on)
  installWeb(on)
  installStop(on)
}
