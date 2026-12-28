import * as vscode from 'vscode';
import { AnythingLLMClient, AnythingLLMError } from './anythingllmClient';
import { Logger } from './logger';

type Input = Record<string, unknown>;
type Tool = { name: string; tool: vscode.LanguageModelTool<unknown> };

class ToolInputError extends Error {}
class ToolResponseError extends Error {}

function objectInput(value: unknown, allowed: string[]): Input {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ToolInputError('Tool input must be an object.');
  }
  const input = value as Input;
  if (Object.keys(input).some((key) => !allowed.includes(key))) {
    throw new ToolInputError('Tool input contains an unexpected property.');
  }
  return input;
}

function text(input: Input, key: string, maxLength: number): string {
  const value = input[key];
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength) {
    throw new ToolInputError(`${key} must be a non-empty string of at most ${maxLength} characters.`);
  }
  return value;
}

function hasControlCharacters(value: string): boolean {
  return Array.from(value).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
}

function slug(input: Input, key: string): string {
  const value = text(input, key, 200);
  if (value !== value.trim() || hasControlCharacters(value)) {
    throw new ToolInputError(`${key} must not contain surrounding whitespace or control characters.`);
  }
  return value;
}

function preview(value: string): string {
  return value.length > 300 ? `${value.slice(0, 300)}... (truncated)` : value;
}

function safeError(name: string, err: unknown): Error {
  if (err instanceof ToolInputError || err instanceof ToolResponseError) return err;
  if (err instanceof AnythingLLMError) {
    Logger.warn(`Language model tool ${name} failed (HTTP ${err.status}).`);
    if (err.status === 401 || err.status === 403) return new Error('AnythingLLM denied access. Check the API key and its scopes.');
    if (err.status === 404) return new Error('AnythingLLM could not find the requested resource.');
    if (err.status === 429) return new Error('AnythingLLM rate limit reached. Try again later.');
    if (err.status === 408) return new Error('AnythingLLM request timed out.');
  } else {
    Logger.warn(`Language model tool ${name} failed.`);
  }
  return new Error('AnythingLLM request failed. Check the connection and extension output.');
}

function createTool(
  name: string,
  run: (input: unknown, signal: AbortSignal) => Promise<unknown>,
  prepare?: (input: unknown) => vscode.PreparedToolInvocation
): Tool {
  return {
    name,
    tool: {
      prepareInvocation: prepare ? (options) => prepare(options.input) : undefined,
      async invoke(options, token) {
        if (token.isCancellationRequested) throw new vscode.CancellationError();
        const controller = new AbortController();
        const listener = token.onCancellationRequested(() => controller.abort());
        if (token.isCancellationRequested) controller.abort();
        try {
          const value = await run(options.input, controller.signal);
          if (token.isCancellationRequested) throw new vscode.CancellationError();
          const result = JSON.stringify(value);
          const bounded = result.length > 24000 ? `${result.slice(0, 24000)}\n[Result truncated]` : result;
          return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(bounded)]);
        } catch (err) {
          if (token.isCancellationRequested) throw new vscode.CancellationError();
          throw safeError(name, err);
        } finally {
          listener.dispose();
        }
      },
    },
  };
}

function searchInput(value: unknown): { workspaceSlug: string; query: string; topN: number } {
  const input = objectInput(value, ['workspaceSlug', 'query', 'topN']);
  const topN = input.topN === undefined ? 4 : input.topN;
  if (typeof topN !== 'number' || !Number.isInteger(topN) || topN < 1 || topN > 20) {
    throw new ToolInputError('topN must be an integer from 1 to 20.');
  }
  return { workspaceSlug: slug(input, 'workspaceSlug'), query: text(input, 'query', 8000), topN };
}

function queryInput(value: unknown): { workspaceSlug: string; message: string; threadSlug: string; mode: 'chat' | 'query' } {
  const input = objectInput(value, ['workspaceSlug', 'message', 'threadSlug', 'mode']);
  const mode = input.mode === undefined ? 'chat' : input.mode;
  if (mode !== 'chat' && mode !== 'query') throw new ToolInputError('mode must be chat or query.');
  return {
    workspaceSlug: slug(input, 'workspaceSlug'),
    message: text(input, 'message', 16000),
    threadSlug: input.threadSlug === undefined ? 'default' : slug(input, 'threadSlug'),
    mode,
  };
}

function uploadInput(value: unknown): { fileName: string; content: string } {
  const input = objectInput(value, ['fileName', 'content']);
  const fileName = text(input, 'fileName', 200);
  if (fileName !== fileName.trim() || /[\\/:*?"<>|]/.test(fileName) ||
      hasControlCharacters(fileName) || fileName === '.' || fileName === '..') {
    throw new ToolInputError('fileName must be a plain file name without path separators or control characters.');
  }
  return { fileName, content: text(input, 'content', 200000) };
}

export function createLanguageModelTools(client: AnythingLLMClient): Tool[] {
  return [
    createTool('anythingllm_tng_list_workspaces', async (value, signal) => {
      objectInput(value, []);
      const workspaces = await client.listWorkspaces(signal);
      return workspaces.map(({ name, slug: workspaceSlug }) => ({ name, slug: workspaceSlug }));
    }),
    createTool('anythingllm_tng_vector_search', async (value, signal) => {
      const input = searchInput(value);
      const results = await client.vectorSearch(input.workspaceSlug, input.query, input.topN, signal);
      return results.map((item) => ({
        score: item.score, document: item.document, text: item.text?.slice(0, 4000),
      }));
    }, (value) => {
      const input = searchInput(value);
      return {
        confirmationMessages: {
          title: 'Search AnythingLLM workspace',
          message: `Send this search to workspace "${input.workspaceSlug}" on the configured AnythingLLM server?\n\n${preview(input.query)}`,
        },
      };
    }),
    createTool('anythingllm_tng_query_workspace', async (value, signal) => {
      const input = queryInput(value);
      return client.queryWorkspace(input.workspaceSlug, input.message, {
        threadSlug: input.threadSlug, mode: input.mode, signal,
      });
    }, (value) => {
      const input = queryInput(value);
      return {
        confirmationMessages: {
          title: 'Chat with AnythingLLM workspace',
          message: `Send this message to workspace "${input.workspaceSlug}", thread "${input.threadSlug}" on the configured AnythingLLM server? It may be saved in server chat history.\n\n${preview(input.message)}`,
        },
      };
    }),
    createTool('anythingllm_tng_upload_document', async (value, signal) => {
      const input = uploadInput(value);
      const result = await client.uploadFile(Buffer.from(input.content, 'utf8'), input.fileName, 'text/plain', {
        signal, disableRetries: true,
      });
      if (!result.success || result.documents.length === 0) {
        throw new ToolResponseError('AnythingLLM did not confirm the document upload.');
      }
      return { documents: result.documents, embedded: false, message: 'Uploaded to AnythingLLM document storage; not embedded in a workspace.' };
    }, (value) => {
      const input = uploadInput(value);
      return {
        confirmationMessages: {
          title: 'Upload document to AnythingLLM',
          message: `Upload "${input.fileName}" (${input.content.length} characters) to the configured AnythingLLM server? This does not embed it in a workspace.\n\n${preview(input.content)}`,
        },
      };
    }),
  ];
}
