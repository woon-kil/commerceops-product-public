/**
 * 커밋된 OpenAPI 명세를 읽고, 실제 응답이 명세에 적힌 상태 코드·스키마와 맞는지 확인합니다.
 * 명세에서 쓰는 키워드(type, required, properties, additionalProperties, $ref, oneOf, enum, items, maxItems, minimum, pattern)만 봅니다.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const SPEC_FILE = resolve(__dirname, '../../../docs/openapi/stock-adjustments.openapi.json');

type Schema = Record<string, any>;
export type Spec = { paths: Record<string, Record<string, any>>; components: { schemas: Record<string, Schema> } };

export const loadSpec = (): Spec => JSON.parse(readFileSync(SPEC_FILE, 'utf8'));

/** 스키마 위반 목록을 돌려줍니다. 비어 있으면 일치입니다. */
export function violations(spec: Spec, schema: Schema, value: unknown, at = '$'): string[] {
  if (schema.$ref) return violations(spec, spec.components.schemas[String(schema.$ref).split('/').pop()!], value, at);
  if (schema.oneOf) {
    const matched = schema.oneOf.filter((option: Schema) => violations(spec, option, value, at).length === 0).length;
    return matched === 1 ? [] : [`${at}: oneOf 중 ${matched}개와 일치`];
  }
  const problems: string[] = [];
  if (schema.enum && !schema.enum.includes(value)) problems.push(`${at}: ${JSON.stringify(value)}는 enum ${JSON.stringify(schema.enum)} 밖`);
  switch (schema.type) {
    case 'object': {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return [`${at}: 객체가 아님`];
      const record = value as Record<string, unknown>;
      for (const key of schema.required ?? []) if (!(key in record)) problems.push(`${at}.${key}: 필수 항목 없음`);
      for (const [key, item] of Object.entries(record)) {
        const property = schema.properties?.[key];
        if (property) problems.push(...violations(spec, property, item, `${at}.${key}`));
        else if (schema.additionalProperties === false) problems.push(`${at}.${key}: 명세에 없는 항목`);
      }
      break;
    }
    case 'array':
      if (!Array.isArray(value)) return [`${at}: 배열이 아님`];
      if (schema.maxItems !== undefined && value.length > schema.maxItems) problems.push(`${at}: ${value.length}개 > maxItems`);
      value.forEach((item, index) => problems.push(...violations(spec, schema.items, item, `${at}[${index}]`)));
      break;
    case 'integer':
      if (!Number.isInteger(value)) return [`${at}: 정수가 아님`];
      if (schema.minimum !== undefined && (value as number) < schema.minimum) problems.push(`${at}: minimum 미만`);
      break;
    case 'string':
      if (typeof value !== 'string') return [`${at}: 문자열이 아님`];
      if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) problems.push(`${at}: pattern 불일치`);
      break;
    case 'boolean':
      if (typeof value !== 'boolean') return [`${at}: 불리언이 아님`];
      break;
  }
  return problems;
}

/** 실제 상태 코드가 명세의 해당 operation에 적혀 있고, 본문이 그 응답 스키마와 맞는지 확인합니다. */
export function documentedMismatch(spec: Spec, path: string, method: string, status: number, body: unknown): string[] {
  const response = spec.paths[path]?.[method]?.responses?.[String(status)];
  if (!response) return [`${method.toUpperCase()} ${path}: 명세에 없는 상태 코드 ${status}`];
  const schema = response.content?.['application/json']?.schema;
  if (!schema) return [`${method.toUpperCase()} ${path} ${status}: 응답 스키마 없음`];
  return violations(spec, schema, body);
}

/** 요청 본문이 명세의 requestBody 스키마와 맞는지 확인합니다. 비어 있으면 명세상 유효한 요청입니다. */
export function requestViolations(spec: Spec, path: string, method: string, body: unknown): string[] {
  const schema = spec.paths[path]?.[method]?.requestBody?.content?.['application/json']?.schema;
  if (!schema) return [`${method.toUpperCase()} ${path}: 요청 스키마 없음`];
  return violations(spec, schema, body);
}
