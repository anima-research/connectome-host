- **Operators, recipe authors and packagers:** the host now depends on
  `@animalabs/agent-framework` `^0.39.0`, `@animalabs/context-manager`
  `^0.31.0` and `@animalabs/membrane` `^0.11.0`. No recipe has to change.
  What you may notice:
  - **Cache.** Changed history tools (`modules.history`) or changed messages
    can cause a one-time cache miss. On models that bind thinking, past
    thinking from the first changed point onward may be left out.
  - **Default strategy and frontdesk, long messages.** A long message is stored
    in parts (by default, over about 6,000 tokens of text). It no longer loses
    its thinking, tool calls and images when those parts are sent raw between
    the head and recent windows. `maxMessageTokens` now applies to each part
    there too. A new part holds up to 1.25 × `targetChunkTokens` of text (3,750
    by default), so only a positive `maxMessageTokens` below that size can cut
    its text; the default is 10,000.
  - **Refused merges.** Summaries that the model refuses to merge even on their
    own are now left out of later compression requests, where they could cause
    more refusals. The agent's own context still has them. Merges quarantined
    before the update don't get this, and the host has no command to clear
    them: `connectome quarantine` covers chunks only (#857). If this leaves a
    bare `/newtopic` nothing to summarize, it stores nothing; give it the text
    (`/newtopic <text>`).
  - **Passthrough** now leaves out tool results without their calls. If the
    newest message holds a result, and the history back to its call doesn't
    fit, the turn ends with `over_budget`. A newer message can let the pair
    drop out. To keep it, raise `agent.contextBudgetTokens`, if the model's
    window has room for that beside the prompt, tools and reply.
  - **Web UI.** When you suppress a tool call, suppress its result too. With a
    workspace, `save_recent_image` can otherwise still save an image from a
    result that the model is no longer sent.
  - **OpenAI.** `/usage`, the TUI and the Web UI now count cache writes apart
    from input. Estimates rise on models that charge extra for writes. A GPT-5.6
    id without rates of its own, such as a plain `gpt-5.6`, shows no price,
    where it showed GPT-5's, unless a priced model serves the request.
    `gpt-5.6-cyber` and GPT-6.1 Sol now have their own. On GPT-5.6 and later,
    `openai-responses` now sends the strategy's cache breakpoints; the ChatGPT
    subscription doesn't. On both, with any OpenAI model, `kv-unified` now
    counts those marks when it weighs a layout, so it can fold differently than
    before.
  - **Claude Opus 5.6 and Sonnet 5.6** now have their own rates in those views.
  - **Anthropic.** "You have reached your specified workspace API usage limits"
    now counts as an authentication failure. Despite the hint to check the
    credential, check the workspace limit or wait for the stated reset. With
    `ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_OAUTH_CREDENTIALS_FILE` it can also
    raise the `auth-rejected` alert; with `ANTHROPIC_API_KEY` alone it doesn't.
    Compression that meets this limit now pauses and tries again, where it could
    quarantine chunks or merges.
  - **MCPL.** In native tool mode, a server that asks for it can receive a
    string argument while the model is still writing it, even if the call never
    runs. To opt out, add `toolInput.streaming` to that server's
    `disabledCapabilities`.

  Details are in the releases of
  [membrane 0.11.0](https://github.com/antra-tess/membrane/releases/tag/v0.11.0),
  [context-manager 0.31.0](https://github.com/anima-research/context-manager/releases/tag/v0.31.0)
  and
  [agent-framework 0.39.0](https://github.com/anima-research/agent-framework/releases/tag/v0.39.0).
