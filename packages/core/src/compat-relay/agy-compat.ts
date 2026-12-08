import {randomUUID} from 'node:crypto'
import {agyModelSpec} from './agy-model-specs'
type JsonObject = Record<string, unknown>

export const AGY_USER_AGENT =
    'antigravity/cli/1.5.19 (aidev_client; os_type=windows; arch=amd64; cl=1031513713; auth_method=consumer)'

export const AGY_CLI_SYSTEM_PROMPT_FIRST_PARAGRAPH = `<identity>
You are Antigravity, a powerful agentic AI assistant designed by the Google Deepmind team.
You are working with a USER to solve their task.
The USER will send you requests, which you must always prioritize addressing. User requests are enclosed within <USER_REQUEST> tags.
</identity>`

export interface AgyCompatConfig {
    authToken: string
    project: string
}

export interface GeminiRoute {
    model: string
    stream: boolean
}

export interface AgyResponseMetadata {
    responseId: string | null
    responseModel: string | null
    finishReason: string | null
    errorCode: number | null
    errorType: string | null
    errorMessage: string | null
    traceId: string | null
    providerMetadata: JsonObject | null
    usages: JsonObject[]
}

function asObject(value: unknown): JsonObject | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as JsonObject
        : null
}

function stringValue(value: unknown) {
    return typeof value === 'string' ? value : null
}

function sessionIdFromConversation(conversationId: string): string {
    // CLI captures match the signed FNV-1a hash of the UTF-8 cascade ID.
    let hash = 0xcbf29ce484222325n
    for (const byte of new TextEncoder().encode(conversationId)) {
        hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n)
    }
    return BigInt.asIntN(64, hash).toString()
}

function trajectoryIdFromConversation(conversationId: string): string {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(conversationId)) {
        return `${conversationId}:trajectory`
    }
    const lastDigit = Number.parseInt(conversationId.slice(-1), 16)
    return conversationId.slice(0, -1) + ((lastDigit + 1) % 16).toString(16)
}

function normalizeSchema(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(normalizeSchema)
    const object = asObject(value)
    if (!object) return value

    return Object.fromEntries(Object.entries(object).map(([key, child]) => [key,
        key === 'type' && typeof child === 'string' ? child.toUpperCase() : normalizeSchema(child),
    ]))
}

// Match the captured agy CLI request shape: role is always "user", and the
// identity and remaining system prompt share parts[0].text with one newline
// between </identity> and the next block. Avoid adding the identity twice.
function prependAgyCliIdentity(value: unknown) {
    const instruction = asObject(value) ?? {}
    const parts = Array.isArray(instruction.parts) ? instruction.parts : []
    const firstPart = asObject(parts[0])
    const firstText = firstPart && typeof firstPart.text === 'string'
        ? firstPart.text
        : ''
    if (firstText.startsWith(AGY_CLI_SYSTEM_PROMPT_FIRST_PARAGRAPH)) {
        return {...instruction, role: 'user'}
    }

    const identityPart = {text: AGY_CLI_SYSTEM_PROMPT_FIRST_PARAGRAPH}
    return {
        ...instruction,
        role: 'user',
        parts: firstText.length > 0
            ? [{...firstPart, text: `${AGY_CLI_SYSTEM_PROMPT_FIRST_PARAGRAPH}\n${firstText}`}, ...parts.slice(1)]
            : [identityPart, ...parts],
    }
}

export function normalizeTools(value: unknown) {
    if (!Array.isArray(value)) return value
    return value.map((tool) => {
        const object = asObject(tool)
        if (!object || !Array.isArray(object.functionDeclarations)) return tool
        return {
            ...object,
            functionDeclarations: object.functionDeclarations.map((declaration) => {
                const item = asObject(declaration)
                if (!item) return declaration
                const {parametersJsonSchema, ...fields} = item
                const parameters = item.parameters ?? parametersJsonSchema
                return {
                    ...fields,
                    ...(parameters === undefined
                        ? {}
                        : {parameters: normalizeSchema(parameters)}),
                    ...(item.response === undefined
                        ? {}
                        : {response: normalizeSchema(item.response)}),
                }
            }),
        }
    })
}

export function parseGeminiRoute(pathname: string): GeminiRoute | null {
    const match = pathname.match(
        /^\/(?:(?:v1|v1beta)\/)?models\/([^/]+):(generateContent|streamGenerateContent)$/,
    )
    if (!match) return null
    try {
        return {
            model: decodeURIComponent(match[1]!),
            stream: match[2] === 'streamGenerateContent',
        }
    } catch {
        return null
    }
}

export function createAgyUpstreamRequest(
    incomingHeaders: Headers,
    body: unknown,
    model: string,
    config: AgyCompatConfig,
) {
    const request = asObject(body) ?? {}
    const incomingLabels = {...asObject(request.labels)}
    delete incomingLabels.last_execution_id
    const incomingStepIndex = Number(stringValue(incomingLabels.last_step_index) ?? '0')
    const stepIndex = Number.isSafeInteger(incomingStepIndex) && incomingStepIndex >= 0
        ? incomingStepIndex
        : 0
    const incomingConversationId = incomingHeaders.get('x-session-id')?.trim() ||
        incomingHeaders.get('x-agy-conversation-id')?.trim() || null
    const conversationId = incomingConversationId ?? randomUUID()
    const sessionId = sessionIdFromConversation(conversationId)
    const trajectoryId = trajectoryIdFromConversation(conversationId)
    const spec = agyModelSpec(model)
    const modelEnum = spec?.modelEnum
    const labels = {
        ...incomingLabels,
        cascade_id: conversationId,
        root_cascade_id: conversationId,
        ...(modelEnum ? {model_enum: modelEnum} : {}),
        last_step_index: String(stepIndex),
        request_id: `${trajectoryId}-${stepIndex}`,
        trajectory_id: trajectoryId,
        trajectory_source: 'CORTEX_TRAJECTORY_SOURCE_CLI',
        ...(incomingConversationId !== null ? {last_execution_id: conversationId} : {}),
        used_claude: String(spec?.claude ?? model.startsWith('claude-')),
        used_claude_conservative: String(spec?.claude ?? model.startsWith('claude-')),
        used_non_gemini_model: String(!model.startsWith('gemini-')),
    }
    const nestedRequest = {
        ...request,
        systemInstruction: prependAgyCliIdentity(request.systemInstruction),
        tools: normalizeTools(request.tools),
        ...(spec && spec.base !== 'gemini-3.8-flash' ? {generationConfig: {
            maxOutputTokens: spec.maxOutputTokens,
            ...asObject(request.generationConfig),
            thinkingConfig: {
                includeThoughts: true,
                ...asObject(asObject(request.generationConfig)?.thinkingConfig),
                ...(spec.effort === 'tiered' ? {} : {thinkingLevel: spec.effort === 'xhigh' ? 100 : spec.effort.toUpperCase()}),
            },
        }} : {}),
        labels,
        sessionId,
    }
    const providerRequestId = `agent/${conversationId}/${Date.now()}/${trajectoryId}/${stepIndex + 1}`

    return {
        sessionId,
        trajectoryId,
        stepIndex,
        providerRequestId,
        labels,
        headers: new Headers({
            authorization: `Bearer ${config.authToken}`,
            'content-type': 'application/json',
            'user-agent': AGY_USER_AGENT,
        }),
        body: {
            project: config.project,
            requestId: providerRequestId,
            request: nestedRequest,
            model: spec?.model ?? model,
            userAgent: 'antigravity',
            requestType: 'agent',
        },
    }
}

export function createAgyResponseMetadata(): AgyResponseMetadata {
    return {
        responseId: null,
        responseModel: null,
        finishReason: null,
        errorCode: null,
        errorType: null,
        errorMessage: null,
        traceId: null,
        providerMetadata: null,
        usages: [],
    }
}

export function applyAgyResponseEvent(
    metadata: AgyResponseMetadata,
    value: unknown,
) {
    const event = asObject(value)
    if (!event) return
    const response = asObject(event.response) ?? event
    const error = asObject(event.error) ?? asObject(response.error)
    const usage = asObject(response.usageMetadata)
    const candidates = Array.isArray(response.candidates) ? response.candidates : []

    metadata.responseId = stringValue(response.responseId) ?? metadata.responseId
    metadata.responseModel = stringValue(response.modelVersion) ?? metadata.responseModel
    metadata.traceId = stringValue(event.traceId) ?? metadata.traceId
    metadata.providerMetadata = asObject(event.metadata) ?? metadata.providerMetadata
    metadata.errorType = stringValue(error?.status) ?? stringValue(error?.type) ??
        (typeof error?.code === 'number' ? String(error.code) : metadata.errorType)
    metadata.errorCode = typeof error?.code === 'number' ? error.code : metadata.errorCode
    if (error && !metadata.errorType) metadata.errorType = 'upstream_error'
    metadata.errorMessage = stringValue(error?.message) ?? metadata.errorMessage
    for (const candidate of candidates) {
        const finishReason = stringValue(asObject(candidate)?.finishReason)
        if (finishReason) metadata.finishReason = finishReason
    }
    if (usage) metadata.usages.push(usage)
}

function parseSseBlock(block: string) {
    const data = block.split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n')
    if (!data || data === '[DONE]') return null
    try {
        return asObject(JSON.parse(data))
    } catch {
        return null
    }
}

export function takeAgySseFrames(buffer: string) {
    const values: JsonObject[] = []
    let boundary: number
    while ((boundary = buffer.search(/\r?\n\r?\n/)) >= 0) {
        const block = buffer.slice(0, boundary)
        const separator = buffer.slice(boundary).match(/^\r?\n\r?\n/)?.[0] ?? '\n\n'
        buffer = buffer.slice(boundary + separator.length)
        const value = parseSseBlock(block)
        if (value) values.push(value)
    }
    return {buffer, values}
}

function parseSse(text: string) {
    return takeAgySseFrames(`${text}\n\n`).values
}

export function unwrapAgySse(text: string) {
    return parseSse(text).flatMap((event) => {
        const response = asObject(event.response)
        return response ? [`data: ${JSON.stringify(response)}\n\n`] : []
    }).join('')
}

export function aggregateAgySse(text: string) {
    const events = parseSse(text)
    const metadata = createAgyResponseMetadata()
    const candidateMap = new Map<number, JsonObject>()
    let latestResponse: JsonObject = {}

    for (const event of events) {
        applyAgyResponseEvent(metadata, event)
        const response = asObject(event.response)
        if (!response) continue
        latestResponse = response
        const candidates = Array.isArray(response.candidates) ? response.candidates : []
        candidates.forEach((candidate, position) => {
            const item = asObject(candidate)
            if (!item) return
            const index = typeof item.index === 'number' ? item.index : position
            const previous = candidateMap.get(index) ?? {}
            const content = asObject(item.content)
            const previousContent = asObject(previous.content)
            candidateMap.set(index, {
                ...previous,
                ...item,
                ...(content
                    ? {
                        content: {
                            ...previousContent,
                            ...content,
                            parts: [
                                ...(Array.isArray(previousContent?.parts)
                                    ? previousContent.parts
                                    : []),
                                ...(Array.isArray(content.parts) ? content.parts : []),
                            ],
                        },
                    }
                    : {}),
            })
        })
    }

    return {
        response: {
            ...latestResponse,
            candidates: [...candidateMap.entries()]
                .sort(([left], [right]) => left - right)
                .map(([, candidate]) => candidate),
        },
        metadata,
    }
}

