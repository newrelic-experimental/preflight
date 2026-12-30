import { SpanStatusCode, context } from '@opentelemetry/api';
import type { ToolCallRecord } from '../storage/types.js';
import { getMcpTracer } from './mcp-tracer.js';
import { createLogger } from '../core/index.js';
import { redactSensitive } from '../config.js';
import { redactTokens } from '../redaction-patterns.js';

const logger = createLogger('tool-call-span');

export function emitToolCallSpan(
  record: ToolCallRecord,
  parentContext: ReturnType<typeof context.active>,
  taskId?: string,
): void {
  const tracer = getMcpTracer();
  const toolName = redactTokens(record.toolName);
  const spanName = `mcp.tool.${toolName}`;

  const isBash = record.toolName === 'Bash';
  const bashCategory = typeof record.bashCategory === 'string' ? record.bashCategory : undefined;
  const bashLeading =
    typeof record.bashLeading === 'string' ? redactTokens(record.bashLeading) : undefined;
  const bashDestructive =
    typeof record.bashDestructive === 'boolean' ? record.bashDestructive : undefined;
  const bashNetwork = typeof record.bashNetwork === 'boolean' ? record.bashNetwork : undefined;

  const span = tracer.startSpan(
    spanName,
    {
      startTime: record.timestamp,
      attributes: {
        'mcp.tool.name': toolName,
        'mcp.tool.use_id': record.toolUseId,
        'ai.session.id': record.sessionId ?? '',
        'mcp.tool.success': record.success,
        ...(record.inputSizeBytes !== undefined && {
          'mcp.tool.input_size_bytes': record.inputSizeBytes,
        }),
        ...(record.outputSizeBytes !== undefined && {
          'mcp.tool.output_size_bytes': record.outputSizeBytes,
        }),
        ...(taskId && { 'ai.task.id': taskId }),
        ...(isBash && bashCategory !== undefined && { 'bash.category': bashCategory }),
        ...(isBash && bashLeading !== undefined && { 'bash.leading': bashLeading }),
        ...(isBash && bashDestructive !== undefined && { 'bash.destructive': bashDestructive }),
        ...(isBash && bashNetwork !== undefined && { 'bash.network': bashNetwork }),
      },
    },
    parentContext,
  );

  let ended = false;

  const error = record.error === undefined ? undefined : redactSensitive(record.error);

  if (record.durationMs != null && Number.isFinite(record.durationMs)) {
    const endTime = record.timestamp + record.durationMs;
    if (!record.success) {
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: error ?? record.errorType ?? 'tool call failed',
      });
      if (error) span.recordException(new Error(error));
    } else {
      span.setStatus({ code: SpanStatusCode.OK });
    }
    if (!ended) {
      span.end(endTime);
      ended = true;
    }
  } else if (!ended) {
    // Orphaned/timeout record — end immediately
    span.setStatus({ code: SpanStatusCode.ERROR, message: 'orphaned tool call (no post event)' });
    span.end();
    ended = true;
  }

  logger.debug('Tool call span emitted', { tool: toolName, success: record.success });
}
