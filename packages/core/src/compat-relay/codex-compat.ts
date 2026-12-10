import {randomUUID} from 'node:crypto'

type JsonObject = Record<string, unknown>

export const CODEX_CLI_SYSTEM_PROMPT_FIRST_PARAGRAPH =
    'You are Codex, an agent based on GPT-6. You and the user share one workspace, and your job is to collaborate with them until their intended goal is completely handled.'

export interface CodexCompatConfig {
    authToken: string
    accountId: string
    installationId: string
}

interface CodexRequestMetadata {
    installationId: string
    sessionId: string
    threadId: string
    hasExplicitConversationId: boolean
    turnId: string
    rootTurnId: string
    windowId: string
    turnMetadata: string
}

function asObject(value: unknown): JsonObject | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as JsonObject
        : null
}

function stringValue(value: unknown) {
    return typeof value === 'string' && value.length > 0 ? value : null
}

function parseObject(value: string | null): JsonObject {
    if (!value) return {}
    try {
        return asObject(JSON.parse(value)) ?? {}
    } catch {
        return {}
    }
}

function contextIdFromSession(sessionId: string): string {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)) {
        return `${sessionId}:context`
    }
    const lastDigit = Number.parseInt(sessionId.slice(-1), 16)
    return sessionId.slice(0, -1) + ((lastDigit + 1) % 16).toString(16)
}

function codexDeveloperText(instructions: unknown, existingText = ''): string {
    const sections = typeof instructions === 'string' &&
        instructions.startsWith(CODEX_CLI_SYSTEM_PROMPT_FIRST_PARAGRAPH)
        ? [instructions]
        : [
            CODEX_CLI_SYSTEM_PROMPT_FIRST_PARAGRAPH,
            ...(typeof instructions === 'string' && instructions.length > 0
                ? [instructions] : []),
        ]
    if (existingText.length > 0) sections.push(existingText)
    return sections.join('\n\n')
}

// Match the captured Codex CLI request shape: the built-in identity is the first
// input_text of a developer message, after any leading additional_tools item.
// Fold the Responses API instructions field into that message and never send the
// identity twice when a compatible client already supplied it.
function withCodexCliDeveloperMessage(input: unknown, instructions: unknown): unknown[] {
    const items = Array.isArray(input)
        ? [...input]
        : input === undefined ? [] : [{type: 'message', role: 'user', content: input}]
    const developerIndex = items.findIndex((item) => {
        const object = asObject(item)
        return object?.role === 'developer' && object.type !== 'additional_tools'
    })

    if (developerIndex >= 0) {
        const developer = asObject(items[developerIndex])!
        const content = Array.isArray(developer.content)
            ? [...developer.content]
            : typeof developer.content === 'string'
                ? [{type: 'input_text', text: developer.content}]
                : []
        const textIndex = content.findIndex((part) =>
            typeof asObject(part)?.text === 'string'
        )
        const existingPart = textIndex >= 0 ? asObject(content[textIndex])! : null
        const existingText = existingPart && typeof existingPart.text === 'string'
            ? existingPart.text
            : ''

        if (!existingText.startsWith(CODEX_CLI_SYSTEM_PROMPT_FIRST_PARAGRAPH)) {
            const textPart = {
                ...(existingPart ?? {}),
                type: 'input_text',
                text: codexDeveloperText(instructions, existingText),
            }
            if (textIndex >= 0) content[textIndex] = textPart
            else content.unshift(textPart)
        } else if (typeof instructions === 'string' && instructions.length > 0 &&
            !instructions.startsWith(CODEX_CLI_SYSTEM_PROMPT_FIRST_PARAGRAPH) &&
            !existingText.includes(`\n\n${instructions}`)) {
            content[textIndex] = {
                ...existingPart,
                text: `${existingText}\n\n${instructions}`,
            }
        }

        const developerMessage = {...developer, type: 'message', role: 'developer', content}
        items.splice(developerIndex, 1)
        let insertAt = 0
        while (asObject(items[insertAt])?.type === 'additional_tools') insertAt++
        items.splice(insertAt, 0, developerMessage)
        return items
    }

    const developerMessage = {
        type: 'message',
        role: 'developer',
        content: [{
            type: 'input_text',
            text: codexDeveloperText(instructions),
        }],
    }
    let insertAt = 0
    while (asObject(items[insertAt])?.type === 'additional_tools') insertAt++
    items.splice(insertAt, 0, developerMessage)
    return items
}

function createMetadata(
    incomingHeaders: Headers,
    requestBody: JsonObject,
    installationId: string,
): CodexRequestMetadata {
    const clientMetadata = asObject(requestBody.client_metadata) ?? {}
    const incomingTurnMetadata = parseObject(
        incomingHeaders.get('x-codex-turn-metadata') ??
        stringValue(clientMetadata['x-codex-turn-metadata']),
    )
    const explicitConversationId = stringValue(incomingHeaders.get('x-session-id')) ??
        stringValue(incomingHeaders.get('session-id')) ??
        stringValue(clientMetadata.session_id) ??
        stringValue(incomingTurnMetadata.session_id) ??
        stringValue(incomingHeaders.get('thread-id')) ??
        stringValue(clientMetadata.thread_id) ??
        stringValue(incomingTurnMetadata.thread_id)
    const hasExplicitConversationId = explicitConversationId !== null
    const sessionId = explicitConversationId ?? randomUUID()
    const threadId = sessionId
    const turnId = stringValue(clientMetadata.turn_id) ??
        stringValue(incomingTurnMetadata.turn_id) ?? randomUUID()
    const rootTurnId = stringValue(clientMetadata.root_turn_id) ??
        stringValue(incomingTurnMetadata.root_turn_id) ?? turnId
    const windowId = incomingHeaders.get('x-codex-window-id') ??
        stringValue(clientMetadata['x-codex-window-id']) ??
        stringValue(incomingTurnMetadata.window_id) ?? `${sessionId}:0`
    const contextWindowId = contextIdFromSession(sessionId)
    const effectiveInstallationId = installationId
    const incomingTurnStartedAt = incomingTurnMetadata.turn_started_at_unix_ms
    const turnMetadata = JSON.stringify({
        ...incomingTurnMetadata,
        installation_id: effectiveInstallationId,
        session_id: sessionId,
        thread_id: threadId,
        agent_name: stringValue(incomingTurnMetadata.agent_name) ?? '/root',
        turn_id: turnId,
        window_id: windowId,
        window_number: 0,
        context_window_id: contextWindowId,
        request_kind: 'turn',
        ...(stringValue(incomingTurnMetadata.history_initialization)
            ? {history_initialization: incomingTurnMetadata.history_initialization} : {}),
        root_turn_id: rootTurnId,
        thread_source: stringValue(incomingTurnMetadata.thread_source) ?? 'user',
        turn_trigger: stringValue(incomingTurnMetadata.turn_trigger) ?? 'exec',
        sandbox: stringValue(incomingTurnMetadata.sandbox) ?? 'none',
        sandbox_mode: stringValue(incomingTurnMetadata.sandbox_mode) ?? 'read-only',
        auto_review_enabled: false,
        node_repl_auto_review_required: false,
        node_repl_disabled: false,
        workspaces: asObject(incomingTurnMetadata.workspaces) ?? {},
        turn_started_at_unix_ms: typeof incomingTurnStartedAt === 'number' &&
            Number.isSafeInteger(incomingTurnStartedAt) && incomingTurnStartedAt >= 0
            ? incomingTurnStartedAt : Date.now(),
        analytics_enabled: true,
        ...(stringValue(requestBody.model) ? {model: requestBody.model} : {}),
        ...(stringValue(asObject(requestBody.reasoning)?.effort)
            ? {reasoning_effort: asObject(requestBody.reasoning)?.effort} : {}),
    })

    return {
        installationId: effectiveInstallationId,
        sessionId,
        threadId,
        hasExplicitConversationId,
        turnId,
        rootTurnId,
        windowId,
        turnMetadata,
    }
}

export function createCodexUpstreamRequest(
    incomingHeaders: Headers,
    body: unknown,
    config: CodexCompatConfig,
) {
    const requestBody = asObject(body) ?? {}
    const metadata = createMetadata(incomingHeaders, requestBody, config.installationId)
    const existingClientMetadata = asObject(requestBody.client_metadata) ?? {}
    const existingReasoning = asObject(requestBody.reasoning) ?? {}
    const existingText = asObject(requestBody.text) ?? {}
    const upstreamBody = {...requestBody}
    delete upstreamBody.max_output_tokens
    delete upstreamBody.stop
    delete upstreamBody.prompt_cache_key
    delete upstreamBody.instructions
    // The Codex backend rejects Responses API metadata sent by Anthropic-compatible
    // clients (Claude Code sends metadata.user_id on every request).
    delete upstreamBody.metadata

    return {
        sessionId: metadata.sessionId,
        headers: new Headers({
            accept: 'text/event-stream',
            authorization: `Bearer ${config.authToken}`,
            'chatgpt-account-id': config.accountId,
            'content-type': 'application/json',
            originator: 'codex_exec',
            'session-id': metadata.sessionId,
            'thread-id': metadata.threadId,
            'user-agent': 'codex_exec/0.172.0 (Windows 10.0.26300; x86_64) unknown (codex_exec; 0.172.0)',
            'x-client-request-id': incomingHeaders.get('x-client-request-id') ?? metadata.sessionId,
            'x-codex-beta-features': 'remote_compaction_v2',
            'x-codex-turn-metadata': metadata.turnMetadata,
            'x-codex-window-id': metadata.windowId,
            'x-openai-internal-codex-responses-lite': 'true',
        }),
        body: {
            ...upstreamBody,
            store: false,
            stream: true,
            input: withCodexCliDeveloperMessage(requestBody.input, requestBody.instructions),
            prompt_cache_key: metadata.hasExplicitConversationId
                ? metadata.sessionId
                : stringValue(requestBody.prompt_cache_key) ?? metadata.sessionId,
            parallel_tool_calls: false,
            reasoning: {
                ...existingReasoning,
                context: 'all_turns',
            },
            text: {
                ...existingText,
            },
            client_metadata: {
                ...existingClientMetadata,
                session_id: metadata.sessionId,
                thread_id: metadata.threadId,
                'x-codex-window-id': metadata.windowId,
                root_turn_id: metadata.rootTurnId,
                turn_id: metadata.turnId,
                'x-codex-turn-metadata': metadata.turnMetadata,
                'x-codex-installation-id': metadata.installationId,
            },
        },
    }
}

interface CodexSseError {
    errorType: string
    errorCode: string | number | null
    errorMessage: string | null
}

interface CodexOutputItem {
    item?: JsonObject
    id?: string
    text: Map<number, string>
}

export function aggregateCodexSse(text: string): {response: JsonObject | null; error: CodexSseError | null} {
    const outputItems = new Map<number, CodexOutputItem>()
    let created: JsonObject | null = null
    let finalResponse: JsonObject | null = null
    let status = 'completed'
    let usage: JsonObject | null = null

    for (const block of text.split(/\r?\n\r?\n/)) {
        const data = block.split(/\r?\n/)
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trimStart())
            .join('\n').trim()
        if (!data || data === '[DONE]') continue
        const event = parseObject(data)
        const response = asObject(event.response)
        usage = asObject(response?.usage) ?? asObject(event.usage) ?? usage

        switch (event.type) {
            case 'error':
            case 'response.failed': {
                const detail = response?.error ?? event.error
                const error = asObject(detail) ?? event
                const code = error.code ?? error.statusCode ?? error.status ?? event.statusCode
                return {
                    response: null,
                    error: {
                        errorType: (error === event ? null : stringValue(error.type)) ??
                            stringValue(error.code) ?? 'api_error',
                        errorCode: typeof code === 'number' ? code : stringValue(code),
                        errorMessage: stringValue(error.message) ?? stringValue(detail),
                    },
                }
            }
            case 'response.created':
                created = response
                break
            case 'response.completed':
            case 'response.incomplete':
                finalResponse = response ?? finalResponse
                status = event.type === 'response.incomplete' ? 'incomplete' : 'completed'
                break
            case 'response.output_item.added':
            case 'response.output_item.done':
            case 'response.output_text.delta':
            case 'response.output_text.done': {
                const index = typeof event.output_index === 'number' ? event.output_index : 0
                const entry: CodexOutputItem = outputItems.get(index) ?? {text: new Map()}
                const item = asObject(event.item)
                if (item) entry.item = item
                const itemId = stringValue(event.item_id)
                if (itemId) entry.id = itemId
                const contentIndex = typeof event.content_index === 'number' ? event.content_index : 0
                if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') {
                    entry.text.set(contentIndex, (entry.text.get(contentIndex) ?? '') + event.delta)
                } else if (event.type === 'response.output_text.done' && typeof event.text === 'string') {
                    entry.text.set(contentIndex, event.text)
                }
                outputItems.set(index, entry)
                break
            }
        }
    }

    if (finalResponse) return {response: finalResponse, error: null}
    if (!created && outputItems.size === 0) return {response: null, error: null}

    const output = [...outputItems.entries()].sort(([left], [right]) => left - right).map(([, {item, id, text}]) => {
        if (text.size === 0) return item
        const content = new Map<number, unknown>(
            Array.isArray(item?.content) ? item.content.map((part, index) => [index, part]) : [],
        )
        for (const [index, value] of text) {
            const part = asObject(content.get(index))
            if (!stringValue(part?.text)) {
                content.set(index, {type: 'output_text', annotations: [], ...part, text: value})
            }
        }
        return {
            ...(id ? {id} : {}),
            type: 'message',
            role: 'assistant',
            status,
            ...item,
            content: [...content.entries()].sort(([left], [right]) => left - right).map(([, part]) => part),
        }
    }).filter((item): item is JsonObject => Boolean(item))
    const outputText = output.flatMap((item) => Array.isArray(item.content) ? item.content : [])
        .map(asObject)
        .filter((part) => part?.type === 'output_text')
        .map((part) => stringValue(part?.text) ?? '')
        .join('')

    return {
        response: {
            id: created?.id ?? null,
            object: 'response',
            status,
            model: created?.model ?? null,
            output_text: outputText,
            output,
            usage,
            error: null,
        },
        error: null,
    }
}

