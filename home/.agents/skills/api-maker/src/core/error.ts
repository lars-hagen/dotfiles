export class ApiMakerError extends Error {
  readonly exitCode: number;

  constructor(message: string);
  constructor(name: string, message: string, exitCode?: number);
  constructor(nameOrMessage: string, message?: string, exitCode = 1) {
    super(message ?? nameOrMessage);
    this.name = message === undefined ? "ApiMakerError" : nameOrMessage;
    this.exitCode = exitCode;
  }
}
