// 利用者に返すエラー。message は内部情報を含めない日本語にする
export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const badRequest = (code: string, msg: string) => new AppError(400, code, msg);
export const notFound = (msg = '見つかりません') => new AppError(404, 'not_found', msg);
export const conflict = (code: string, msg: string) => new AppError(409, code, msg);
