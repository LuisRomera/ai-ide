/** What can be in an OpenAPI document, 2.0 to 3.2, and how it is checked. Without the page: it also runs in a worker. */

export type Value = null | boolean | number | string | Value[] | { [k: string]: Value };
export type Obj = { [k: string]: Value };
export const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** `Name`, `[Name]` a list, `{Name}` with any keys, `=a,b` one of those; `&` it may be a reference, `!` it has to be there. */
interface Shape { keys: Record<string, string>; /** What the other keys have; `?` anything. */ rest?: string }
const shapes = (v: number): Record<string, Shape> => {
  const v3 = v >= 3;
  const v31 = v >= 3.1;
  const v32 = v >= 3.2;
  const METHODS = Object.fromEntries(['get', 'post', 'put', 'delete', 'patch', 'head', 'options', ...(v3 ? ['trace'] : []), ...(v32 ? ['query'] : [])].map((m) => [m, 'Operation']));
  const LIMITS = { format: 'string', default: 'any', enum: '[any]', maximum: 'number', minimum: 'number', maxLength: 'number', minLength: 'number', pattern: 'string', maxItems: 'number', minItems: 'number', uniqueItems: 'boolean', multipleOf: 'number',
    exclusiveMaximum: v31 ? 'number' : 'boolean', exclusiveMinimum: v31 ? 'number' : 'boolean' };
  const TYPE = v31 ? 'any' : `=string,number,integer,boolean,array,object${v3 ? '' : ',file'}`;
  const common = {
    Info: { keys: { title: 'string!', version: 'string!', description: 'string', termsOfService: 'string', contact: 'Contact', license: 'License', ...(v31 ? { summary: 'string' } : {}) } },
    Contact: { keys: { name: 'string', url: 'string', email: 'string' } },
    License: { keys: { name: 'string!', url: 'string', ...(v31 ? { identifier: 'string' } : {}) } },
    Docs: { keys: { url: 'string!', description: 'string' } },
    Tag: { keys: { name: 'string!', description: 'string', externalDocs: 'Docs', ...(v32 ? { summary: 'string', parent: 'string', kind: 'string' } : {}) } },
    Security: { keys: {}, rest: '[string]' },
    Paths: { keys: {}, rest: 'PathItem' },
    Xml: { keys: { name: 'string', namespace: 'string', prefix: 'string', attribute: 'boolean', wrapped: 'boolean', ...(v32 ? { nodeType: 'string' } : {}) } },
  } satisfies Record<string, Shape>;
  if (!v3) return {
    ...common,
    Root: { keys: { swagger: 'string!', info: 'Info!', host: 'string', basePath: 'string', schemes: '[=http,https,ws,wss]', consumes: '[string]', produces: '[string]', paths: 'Paths!', definitions: '{Schema&}', parameters: '{Parameter}', responses: '{Response}', securityDefinitions: '{SecurityScheme}', security: '[Security]', tags: '[Tag]', externalDocs: 'Docs' } },
    PathItem: { keys: { $ref: 'string', ...METHODS, parameters: '[Parameter&]' } },
    Operation: { keys: { tags: '[string]', summary: 'string', description: 'string', operationId: 'string', parameters: '[Parameter&]', responses: '{Response&}!', consumes: '[string]', produces: '[string]', schemes: '[=http,https,ws,wss]', deprecated: 'boolean', security: '[Security]', externalDocs: 'Docs' } },
    Parameter: { keys: { name: 'string!', in: '=query,header,path,formData,body!', description: 'string', required: 'boolean', schema: 'Schema&', type: TYPE, items: 'Schema', collectionFormat: '=csv,ssv,tsv,pipes,multi', allowEmptyValue: 'boolean', ...LIMITS } },
    Response: { keys: { description: 'string!', schema: 'Schema&', headers: '{Header}', examples: 'any' } },
    Header: { keys: { description: 'string', type: TYPE, items: 'Schema', collectionFormat: 'string', ...LIMITS } },
    SecurityScheme: { keys: { type: '=basic,apiKey,oauth2!', description: 'string', name: 'string', in: '=query,header', flow: '=implicit,password,application,accessCode', authorizationUrl: 'string', tokenUrl: 'string', scopes: '{string}' } },
    Schema: { keys: { type: TYPE, title: 'string', description: 'string', properties: '{Schema&}', additionalProperties: 'any', items: 'Schema&', allOf: '[Schema&]', required: '[string]', readOnly: 'boolean', discriminator: 'string', xml: 'Xml', externalDocs: 'Docs', example: 'any', maxProperties: 'number', minProperties: 'number', ...LIMITS } },
  };
  const MEDIA = { schema: 'Schema&', example: 'any', examples: '{Example&}' };
  const PARAMETER = { description: 'string', required: 'boolean', deprecated: 'boolean', allowEmptyValue: 'boolean', style: '=matrix,label,form,simple,spaceDelimited,pipeDelimited,deepObject' + (v32 ? ',cookie' : ''), explode: 'boolean', allowReserved: 'boolean', ...MEDIA, content: '{MediaType}' };
  return {
    ...common,
    Root: { keys: { openapi: 'string!', info: 'Info!', servers: '[Server]', paths: v31 ? 'Paths' : 'Paths!', components: 'Components', security: '[Security]', tags: '[Tag]', externalDocs: 'Docs', ...(v31 ? { webhooks: '{PathItem&}', jsonSchemaDialect: 'string' } : {}), ...(v32 ? { $self: 'string' } : {}) } },
    Server: { keys: { url: 'string!', description: 'string', variables: '{Variable}', ...(v32 ? { name: 'string' } : {}) } },
    Variable: { keys: { enum: '[string]', default: 'string!', description: 'string' } },
    Components: { keys: { schemas: '{Schema&}', responses: '{Response&}', parameters: '{Parameter&}', examples: '{Example&}', requestBodies: '{RequestBody&}', headers: '{Header&}', securitySchemes: '{SecurityScheme&}', links: '{Link&}', callbacks: '{Callback&}', ...(v31 ? { pathItems: '{PathItem&}' } : {}), ...(v32 ? { mediaTypes: '{MediaType&}' } : {}) } },
    PathItem: { keys: { $ref: 'string', summary: 'string', description: 'string', ...METHODS, servers: '[Server]', parameters: '[Parameter&]', ...(v32 ? { additionalOperations: '{Operation}' } : {}) } },
    Operation: { keys: { tags: '[string]', summary: 'string', description: 'string', externalDocs: 'Docs', operationId: 'string', parameters: '[Parameter&]', requestBody: 'RequestBody&', responses: v31 ? '{Response&}' : '{Response&}!', callbacks: '{Callback&}', deprecated: 'boolean', security: '[Security]', servers: '[Server]' } },
    Parameter: { keys: { name: 'string!', in: `=query,header,path,cookie${v32 ? ',querystring' : ''}!`, ...PARAMETER } },
    Header: { keys: PARAMETER },
    RequestBody: { keys: { description: 'string', content: '{MediaType}!', required: 'boolean' } },
    MediaType: { keys: { ...MEDIA, encoding: '{Encoding}', ...(v32 ? { itemSchema: 'Schema&', prefixEncoding: 'any', itemEncoding: 'any', description: 'string' } : {}) } },
    Encoding: { keys: { contentType: 'string', headers: '{Header&}', style: 'string', explode: 'boolean', allowReserved: 'boolean', ...(v32 ? { encoding: 'any', prefixEncoding: 'any', itemEncoding: 'any' } : {}) } },
    Response: { keys: { description: v32 ? 'string' : 'string!', headers: '{Header&}', content: '{MediaType}', links: '{Link&}', ...(v32 ? { summary: 'string' } : {}) } },
    Callback: { keys: {}, rest: 'PathItem&' },
    Example: { keys: { summary: 'string', description: 'string', value: 'any', externalValue: 'string', ...(v32 ? { dataValue: 'any', serializedValue: 'string' } : {}) } },
    Link: { keys: { operationRef: 'string', operationId: 'string', parameters: '{any}', requestBody: 'any', description: 'string', server: 'Server' } },
    SecurityScheme: { keys: { type: `=apiKey,http,oauth2,openIdConnect${v31 ? ',mutualTLS' : ''}!`, description: 'string', name: 'string', in: '=query,header,cookie', scheme: 'string', bearerFormat: 'string', flows: 'Flows', openIdConnectUrl: 'string', ...(v32 ? { oauth2MetadataUrl: 'string', deprecated: 'boolean' } : {}) } },
    Flows: { keys: { implicit: 'Flow', password: 'Flow', clientCredentials: 'Flow', authorizationCode: 'Flow', ...(v32 ? { deviceAuthorization: 'Flow' } : {}) } },
    Flow: { keys: { authorizationUrl: 'string', tokenUrl: 'string', refreshUrl: 'string', scopes: '{string}!', ...(v32 ? { deviceAuthorizationUrl: 'string' } : {}) } },
    Discriminator: { keys: { propertyName: 'string!', mapping: '{string}', ...(v32 ? { defaultMapping: 'string' } : {}) } },
    Schema: { keys: { type: TYPE, title: 'string', description: 'string', properties: '{Schema&}', additionalProperties: 'any', items: 'Schema&', allOf: '[Schema&]', oneOf: '[Schema&]', anyOf: '[Schema&]', not: 'Schema&', required: '[string]', ...(v31 ? { examples: '[any]', const: 'any', contentMediaType: 'string', contentEncoding: 'string', $defs: '{Schema&}', if: 'Schema&', then: 'Schema&', else: 'Schema&', prefixItems: '[Schema&]', patternProperties: '{Schema&}' } : { nullable: 'boolean' }), discriminator: 'Discriminator', readOnly: 'boolean', writeOnly: 'boolean', xml: 'Xml', externalDocs: 'Docs', example: 'any', deprecated: 'boolean', maxProperties: 'number', minProperties: 'number', ...LIMITS }, ...(v31 ? { rest: '?' } : {}) },
  };
};
const made = new Map<number, Record<string, Shape>>();
export function shapesOf(version: number) {
  let s = made.get(version);
  if (!s) made.set(version, (s = shapes(version)));
  return s;
}
/** 2, 3, 3.1 or 3.2. */
export function versionOf(text: string): number {
  const v = /^[ \t{]*["']?(?:openapi|swagger)["']?\s*:\s*["']?(\d+(?:\.\d+)?)/m.exec(text)?.[1] ?? '3';
  return v.startsWith('2') ? 2 : Number(v) >= 3.2 ? 3.2 : Number(v) >= 3.1 ? 3.1 : 3;
}
export const METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'trace', 'query'];

/** What a type has inside a key, or in each of its elements. */
export function inside(type: string, key: string, version: number): string {
  const t = type.replace(/[!&]+$/, '');
  if (/^[[{]/.test(t)) return t.slice(1, -1);
  const s = shapesOf(version)[t];
  return s ? s.keys[key] ?? (s.rest === '?' ? 'any' : s.rest ?? 'any') : 'any';
}
/** The type of what is at a path, from the root. */
export const typeAt = (path: string[], version: number) => path.reduce((t, k) => inside(t, k, version), 'Root');

export const escapeKey = (k: string) => k.replaceAll('~', '~0').replaceAll('/', '~1');
export const unescapeKey = (k: string) => { try { k = decodeURIComponent(k); } catch { /* as it is */ } return k.replaceAll('~1', '/').replaceAll('~0', '~'); };
/** What a JSON pointer leads to. */
export function at(root: Value | undefined, pointer: string): Value | undefined {
  let v = root;
  for (const k of pointer.split('/').slice(1).map(unescapeKey)) v = Array.isArray(v) ? v[Number(k)] : isObj(v) && Object.hasOwn(v, k) ? v[k] : undefined;
  return v;
}
/** Where the things of each type are kept, to refer to them. */
export const home = (type: string, version: number): string | null => {
  const t = type.replace(/[!&]+$/, '');
  if (version === 2) return ({ Schema: '/definitions', Parameter: '/parameters', Response: '/responses' } as Record<string, string>)[t] ?? null;
  const at = Object.entries(shapesOf(version).Components.keys).find(([, v]) => v.replace(/[{}&]/g, '') === t)?.[0];
  return at ? `/components/${at}` : null;
};

/** The messages are made by the page, which knows the language. */
export interface Problem { code: 'syntax' | 'unknown' | 'missing' | 'type' | 'enum' | 'ref' | 'slash' | 'param' | 'param-extra' | 'param-required' | 'status' | 'operation-id' | 'security' | 'items' | 'required' | 'body'; args: string[]; from: number; to: number; weak?: boolean }
export interface Checked { version: number; value: Value; problems: Problem[]; /** Where things are: pointer, offset. */ places: Record<string, number>; /** References to other files. */ files: { ref: string; from: number; to: number }[] }
