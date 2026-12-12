export type ItemMetadata = {
  content_hash?: string;
  lastCrawled?: string;
  lastIndexed?: string;
  source?: string;
  source_url?: string;
  system?: string;
};

export type ItemRecord = {
  id: string;
  key: string;
  metadata?: ItemMetadata;
  status?: string;
};

export type ItemsAuth = {
  accountId: string;
  apiToken: string;
  instanceId: string;
};

function itemsUrl(auth: ItemsAuth, suffix = ""): string {
  return `https://api.cloudflare.com/client/v4/accounts/${auth.accountId}/ai-search/instances/${auth.instanceId}/items${suffix}`;
}

function instanceUrl(auth: ItemsAuth): string {
  return `https://api.cloudflare.com/client/v4/accounts/${auth.accountId}/ai-search/instances/${auth.instanceId}`;
}

type ItemError = {
  code: number;
};

type ItemBody = {
  detail: string;
  errors: Array<ItemError>;
  items: Array<ItemRecord>;
  record: ItemRecord | null;
  totalCount: number | undefined;
};

function isPlainObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isDigitString(value: unknown): value is string {
  return typeof value === "string" && /^[0-9]+$/.test(value);
}

function isItemMetadata(value: unknown): value is ItemMetadata {
  if (!isPlainObject(value)) {
    return false;
  }

  if (
    "content_hash" in value &&
    value.content_hash !== undefined &&
    !isString(value.content_hash)
  ) {
    return false;
  }

  if ("lastCrawled" in value && value.lastCrawled !== undefined && !isString(value.lastCrawled)) {
    return false;
  }

  if ("lastIndexed" in value && value.lastIndexed !== undefined && !isString(value.lastIndexed)) {
    return false;
  }

  if ("source" in value && value.source !== undefined && !isString(value.source)) {
    return false;
  }

  if ("source_url" in value && value.source_url !== undefined && !isString(value.source_url)) {
    return false;
  }

  if ("system" in value && value.system !== undefined && !isString(value.system)) {
    return false;
  }

  return true;
}

function isItemRecord(value: unknown): value is ItemRecord {
  if (!isPlainObject(value) || !("id" in value) || !("key" in value)) {
    return false;
  }

  if (!isString(value.id) || !isString(value.key) || value.id === "" || value.key === "") {
    return false;
  }

  if ("metadata" in value && value.metadata !== undefined && !isItemMetadata(value.metadata)) {
    return false;
  }

  if ("status" in value && value.status !== undefined && !isString(value.status)) {
    return false;
  }

  return true;
}

function isError(value: unknown): value is Error {
  return isPlainObject(value) && "message" in value && isString(value.message);
}

async function readBody(response: Response): Promise<ItemBody> {
  const body: unknown = await response.json();
  const detail = JSON.stringify(isPlainObject(body) && "errors" in body ? body.errors : body);
  const errors: Array<ItemError> = [];
  const items: Array<ItemRecord> = [];
  let record: ItemRecord | null = null;
  let totalCount: number | undefined;

  if (!isPlainObject(body)) {
    return { detail, errors, items, record, totalCount };
  }

  if ("errors" in body && Array.isArray(body.errors)) {
    for (const error of body.errors) {
      if (!isPlainObject(error) || !("code" in error)) {
        continue;
      }

      const code = isFiniteNumber(error.code)
        ? error.code
        : isDigitString(error.code)
          ? Number(error.code)
          : null;

      if (code !== null) {
        errors.push({ code });
      }
    }
  }

  if ("result" in body && Array.isArray(body.result)) {
    for (const item of body.result) {
      if (isItemRecord(item)) {
        items.push(item);
      }
    }
  } else if ("result" in body && isItemRecord(body.result)) {
    record = body.result;
  }

  if (
    "result_info" in body &&
    isPlainObject(body.result_info) &&
    "total_count" in body.result_info &&
    isFiniteNumber(body.result_info.total_count)
  ) {
    totalCount = body.result_info.total_count;
  }

  return { detail, errors, items, record, totalCount };
}

const RETRY_DELAYS_MS = [2000, 4000, 8000, 16_000];

const RETRYABLE_ITEM_CODES = new Set([1015, 7009, 7114]);

const ALREADY_EXISTS_CODE = 7042;

export class ItemApiError extends Error {
  readonly code: number | null;

  constructor(message: string, code: number | null) {
    super(message);
    this.name = "ItemApiError";
    this.code = code;
  }
}

export type ItemRequestOptions = {
  onOverload?: () => void;
  sleep?: (ms: number) => Promise<void>;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function itemErrorCode(body: ItemBody, expected?: number): number | null {
  for (const error of body.errors) {
    if (expected === undefined || error.code === expected) {
      return error.code;
    }
  }

  return null;
}

function retryableItemCode(body: ItemBody): number | null {
  const code = itemErrorCode(body);

  return code !== null && RETRYABLE_ITEM_CODES.has(code) ? code : null;
}

async function withItemRetries(
  request: () => Promise<Response>,
  options?: ItemRequestOptions,
): Promise<{ body: ItemBody; response: Response }> {
  let response: Response | undefined;
  let body: ItemBody = { detail: "", errors: [], items: [], record: null, totalCount: undefined };

  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
    response = await request();
    body = await readBody(response);
    const code = retryableItemCode(body);

    if (code !== null) {
      options?.onOverload?.();
    }

    if (response.ok || code === null || attempt === RETRY_DELAYS_MS.length) {
      return { body, response };
    }

    await (options?.sleep ?? sleep)(RETRY_DELAYS_MS[attempt] ?? 16_000);
  }

  if (!response) {
    throw new Error("item request was not sent");
  }

  return { body, response };
}

async function cfFetch(url: string | URL, init?: RequestInit): Promise<Response> {
  let lastError: unknown;

  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      const response = await fetch(url, init);

      if (
        (response.status === 429 || response.status === 503) &&
        attempt < RETRY_DELAYS_MS.length
      ) {
        await sleep(RETRY_DELAYS_MS[attempt] ?? 16_000);
        continue;
      }

      return response;
    } catch (error) {
      lastError = error;

      if (attempt === RETRY_DELAYS_MS.length) {
        throw error;
      }

      await sleep(RETRY_DELAYS_MS[attempt] ?? 16_000);
    }
  }

  throw isError(lastError) ? lastError : new Error(String(lastError));
}

export async function getInstance(auth: ItemsAuth): Promise<boolean> {
  const response = await fetch(instanceUrl(auth), {
    headers: { authorization: `Bearer ${auth.apiToken}` },
  });

  if (response.status === 404) {
    return false;
  }

  if (!response.ok) {
    throw new Error(`instance get failed ${response.status}: ${(await readBody(response)).detail}`);
  }

  return true;
}

export async function createInstance(auth: ItemsAuth): Promise<void> {
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${auth.accountId}/ai-search/instances`,
    {
      body: JSON.stringify({
        chunk_size: 256,
        custom_metadata: [
          { data_type: "text", field_name: "system" },
          { data_type: "text", field_name: "source" },
          { data_type: "text", field_name: "source_url" },
          { data_type: "text", field_name: "lastCrawled" },
          { data_type: "text", field_name: "lastIndexed" },
        ],
        fusion_method: "rrf",
        id: auth.instanceId,
        index_method: { keyword: true, vector: true },
        rewrite_query: false,
      }),
      headers: {
        authorization: `Bearer ${auth.apiToken}`,
        "content-type": "application/json",
      },
      method: "POST",
    },
  );

  if (!response.ok) {
    throw new Error(
      `instance create failed ${response.status}: ${(await readBody(response)).detail}`,
    );
  }
}

export async function ensureInstance(auth: ItemsAuth): Promise<void> {
  if (await getInstance(auth)) {
    return;
  }

  await createInstance(auth);
}

export async function uploadItem(
  auth: ItemsAuth,
  key: string,
  content: string,
  metadata: Record<string, string>,
  options?: ItemRequestOptions,
): Promise<ItemRecord> {
  const form = () => {
    const body = new FormData();
    body.append("file", new Blob([content], { type: "text/markdown" }), key);
    body.append("metadata", JSON.stringify(metadata));
    body.append("wait_for_completion", "true");

    return body;
  };

  const { body, response } = await withItemRetries(
    () =>
      cfFetch(itemsUrl(auth), {
        body: form(),
        headers: { authorization: `Bearer ${auth.apiToken}` },
        method: "POST",
      }),
    options,
  );

  if (!response.ok) {
    if (itemErrorCode(body, ALREADY_EXISTS_CODE) === ALREADY_EXISTS_CODE) {
      return findItemByKey(auth, key, options);
    }

    throw new ItemApiError(`item upload failed ${key}: ${body.detail}`, itemErrorCode(body));
  }

  if (!body.record) {
    throw new Error(`item upload returned no id for ${key}`);
  }

  return body.record;
}

async function findItemByKey(
  auth: ItemsAuth,
  key: string,
  options?: ItemRequestOptions,
): Promise<ItemRecord> {
  const url = new URL(itemsUrl(auth));
  url.searchParams.set("key", key);
  url.searchParams.set("source", "builtin");
  url.searchParams.set("per_page", "1");

  const { body, response } = await withItemRetries(
    () =>
      cfFetch(url, {
        headers: { authorization: `Bearer ${auth.apiToken}` },
      }),
    options,
  );

  if (!response.ok) {
    throw new ItemApiError(`item lookup failed ${key}: ${body.detail}`, itemErrorCode(body));
  }

  const match = body.items.find((item) => item.key === key && item.id !== key);

  if (!match) {
    throw new Error(`item ${key} already exists but its id was not found`);
  }

  return { id: match.id, key: match.key, metadata: match.metadata, status: match.status };
}

export async function listItems(
  auth: ItemsAuth,
  options?: ItemRequestOptions,
): Promise<Array<ItemRecord>> {
  const items: Array<ItemRecord> = [];
  let page = 1;

  for (;;) {
    const url = new URL(itemsUrl(auth));
    url.searchParams.set("page", String(page));
    url.searchParams.set("per_page", "50");
    url.searchParams.set("source", "builtin");

    const { body, response } = await withItemRetries(
      () =>
        cfFetch(url, {
          headers: { authorization: `Bearer ${auth.apiToken}` },
        }),
      options,
    );

    if (!response.ok) {
      throw new ItemApiError(`item list failed: ${body.detail}`, itemErrorCode(body));
    }

    items.push(...body.items);

    if (body.items.length === 0 || items.length >= (body.totalCount ?? items.length)) {
      break;
    }

    page += 1;
  }

  return items;
}

export async function deleteItem(
  auth: ItemsAuth,
  itemId: string,
  options?: ItemRequestOptions,
): Promise<void> {
  const { body, response } = await withItemRetries(
    () =>
      cfFetch(itemsUrl(auth, `/${itemId}`), {
        headers: { authorization: `Bearer ${auth.apiToken}` },
        method: "DELETE",
      }),
    options,
  );

  if (!response.ok && response.status !== 404) {
    throw new ItemApiError(`item delete failed ${itemId}: ${body.detail}`, itemErrorCode(body));
  }
}
