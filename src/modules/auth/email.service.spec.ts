import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import { EmailService } from './email.service';

jest.mock('nodemailer', () => ({
  createTransport: jest.fn(),
}));

describe('EmailService', () => {
  const sendMailMock = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    (nodemailer.createTransport as jest.Mock).mockReturnValue({
      sendMail: sendMailMock.mockResolvedValue({ messageId: 'msg-1' }),
    });
  });

  const makeConfig = (values: Record<string, string | undefined>) =>
    ({
      get: <T = string>(key: string) => values[key] as T | undefined,
    }) as unknown as ConfigService;

  it('sends via Gmail SMTP and still logs OTP when LOG_OTP_IN_LOGS=true', async () => {
    const service = new EmailService(
      makeConfig({
        NODE_ENV: 'development',
        MAIL_PROVIDER: 'gmail',
        SMTP_HOST: 'smtp.gmail.com',
        SMTP_PORT: '465',
        SMTP_USER: 'fudbike@gmail.com',
        SMTP_PASS: 'abcd efgh ijkl mnop',
        LOG_OTP_IN_LOGS: 'true',
      }),
    );

    const logSpy = jest.spyOn((service as unknown as { logger: { log: jest.Mock } }).logger, 'log');

    await service.sendOtpEmail('student@fud.edu.ng', '482910', 10);

    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('482910'));
    expect(nodemailer.createTransport).toHaveBeenCalledWith(
      expect.objectContaining({
        service: 'gmail',
        host: 'smtp.gmail.com',
        port: 465,
        secure: true,
        auth: {
          user: 'fudbike@gmail.com',
          pass: 'abcd efgh ijkl mnop',
        },
      }),
    );
    expect(sendMailMock).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'student@fud.edu.ng',
        subject: '482910 is your FUD Campus Bike sign-in code',
      }),
    );
  });

  it('logs OTP and skips SMTP cleanly when Gmail credentials are not set yet in dev', async () => {
    const service = new EmailService(
      makeConfig({
        NODE_ENV: 'development',
        MAIL_PROVIDER: 'gmail',
        SMTP_HOST: 'smtp.gmail.com',
        SMTP_USER: '',
        SMTP_PASS: '',
        LOG_OTP_IN_LOGS: 'true',
      }),
    );

    const logSpy = jest.spyOn((service as unknown as { logger: { log: jest.Mock } }).logger, 'log');

    await service.sendOtpEmail('biker@fud.edu.ng', '123456', 10);

    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('123456'));
    expect(nodemailer.createTransport).not.toHaveBeenCalled();
  });

  it('does not log OTP in production when LOG_OTP_IN_LOGS is false/unset', async () => {
    const service = new EmailService(
      makeConfig({
        NODE_ENV: 'production',
        MAIL_PROVIDER: 'gmail',
        SMTP_USER: 'fudbike@gmail.com',
        SMTP_PASS: 'app-password',
      }),
    );

    const logSpy = jest.spyOn((service as unknown as { logger: { log: jest.Mock } }).logger, 'log');

    await service.sendOtpEmail('student@fud.edu.ng', '654321', 10);

    expect(logSpy).not.toHaveBeenCalled();
    expect(sendMailMock).toHaveBeenCalledTimes(1);
  });
});
