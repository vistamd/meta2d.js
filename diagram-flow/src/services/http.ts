/**
 * 前端 API 错误类型（0.7.0）：保留 HTTP 状态码与响应体，供保存冲突（409 + diff）等分支判断。
 */
export class ApiError extends Error {
  status: number;
  body: any;
  constructor(message: string, status: number, body: any) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
  }
}
