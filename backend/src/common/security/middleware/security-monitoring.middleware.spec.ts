import { jest } from "@jest/globals";
import { BadRequestException } from "@nestjs/common";
import type { Request, Response } from "express";
import { SecurityMonitoringMiddleware } from "./security-monitoring.middleware";
import { SecurityLogger } from "../logging/security-logger";
import { ThreatPatterns } from "../threat-detection/patterns";

const resetPatterns = () => {
  for (const pattern of [
    ...ThreatPatterns.CRITICAL_SQL_PATTERNS,
    ...ThreatPatterns.CRITICAL_NOSQL_PATTERNS,
  ])
    pattern.lastIndex = 0;
};

// Only the request properties read by monitoring are needed at this seam.
const request = (overrides: Partial<Request> = {}): Request =>
  ({
    path: "/api/synthetic",
    method: "POST",
    ip: "127.0.0.1",
    query: { note: "synthetic" },
    headers: { "user-agent": "synthetic-agent" },
    ...overrides,
  }) as Request;

const threats = [
  ["XSS", "<img src=x onerror=alert(1)>", "CRITICAL_XSS"],
  ["SQL", "synthetic' OR 1=1", "CRITICAL_SQL_INJECTION"],
  ["NoSQL", "$where function synthetic() {}", "CRITICAL_NOSQL_INJECTION"],
];

describe("SecurityMonitoringMiddleware", () => {
  const response = {} as Response;
  const next = jest.fn();
  let middleware: SecurityMonitoringMiddleware;
  let logs: {
    threat: ReturnType<typeof jest.spyOn<SecurityLogger, "logThreatDetection">>;
    injection: ReturnType<
      typeof jest.spyOn<SecurityLogger, "logHeaderInjection">
    >;
    length: ReturnType<
      typeof jest.spyOn<SecurityLogger, "logExcessiveHeaderLength">
    >;
    contentType: ReturnType<
      typeof jest.spyOn<SecurityLogger, "logSuspiciousContentType">
    >;
    error: ReturnType<typeof jest.spyOn<SecurityLogger, "logError">>;
  };

  beforeEach(() => {
    resetPatterns();
    next.mockClear();
    logs = {
      threat: jest
        .spyOn(SecurityLogger.prototype, "logThreatDetection")
        .mockImplementation(() => {}),
      injection: jest
        .spyOn(SecurityLogger.prototype, "logHeaderInjection")
        .mockImplementation(() => {}),
      length: jest
        .spyOn(SecurityLogger.prototype, "logExcessiveHeaderLength")
        .mockImplementation(() => {}),
      contentType: jest
        .spyOn(SecurityLogger.prototype, "logSuspiciousContentType")
        .mockImplementation(() => {}),
      error: jest
        .spyOn(SecurityLogger.prototype, "logError")
        .mockImplementation(() => {}),
    };
    middleware = new SecurityMonitoringMiddleware();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    resetPatterns();
  });

  const expectNoLogs = () => {
    for (const log of Object.values(logs)) expect(log).not.toHaveBeenCalled();
  };

  it("continues a benign query once without logging", () => {
    expect(() => middleware.use(request(), response, next)).not.toThrow();
    expect(next).toHaveBeenCalledTimes(1);
    expectNoLogs();
  });

  it("logs query XSS before rejecting it without continuing", () => {
    let loggedBeforeThrow = false;
    const run = () => {
      try {
        middleware.use(
          request({ query: { note: threats[0][1] } }),
          response,
          next,
        );
      } catch (error) {
        loggedBeforeThrow = logs.threat.mock.calls.length === 1;
        throw error;
      }
    };
    expect(run).toThrow(
      new BadRequestException("Request contains potentially malicious content"),
    );
    expect(loggedBeforeThrow).toBe(true);
    expect(logs.threat).toHaveBeenCalledWith({
      threats: "CRITICAL_XSS",
      context: "query.[field:0]",
      path: "/api/synthetic",
      method: "POST",
      ip: "127.0.0.1",
      userAgent: "synthetic-agent",
    });
    expect(next).not.toHaveBeenCalled();
    expect(logs.error).not.toHaveBeenCalled();
  });

  it.each(threats.slice(1))(
    "logs query %s without rejecting it",
    (_name, value, threat) => {
      expect(() =>
        middleware.use(request({ query: { note: value } }), response, next),
      ).not.toThrow();
      expect(next).toHaveBeenCalledTimes(1);
      expect(logs.threat).toHaveBeenCalledTimes(1);
      expect(logs.threat).toHaveBeenCalledWith({
        threats: threat,
        context: "query.[field:0]",
        path: "/api/synthetic",
        method: "POST",
        ip: "127.0.0.1",
        userAgent: "synthetic-agent",
      });
      expect(JSON.stringify(logs.threat.mock.calls)).not.toContain(value);
    },
  );

  it.each(["x-forwarded-for", "x-real-ip", "user-agent"])(
    "logs CR/LF in %s without blocking",
    (header) => {
      middleware.use(
        request({ headers: { [header]: "synthetic\r\ninjected" } }),
        response,
        next,
      );
      expect(logs.injection).toHaveBeenCalledWith({
        header,
        value: "synthetic\r\ninjected",
        ip: "127.0.0.1",
        path: "/api/synthetic",
      });
      expect(next).toHaveBeenCalledTimes(1);
    },
  );

  it.each([2000, 2001])(
    "retains the header length boundary at %s",
    (length) => {
      middleware.use(
        request({ headers: { "user-agent": "s".repeat(length) } }),
        response,
        next,
      );
      expect(logs.length).toHaveBeenCalledTimes(length === 2001 ? 1 : 0);
      if (length === 2001)
        expect(logs.length).toHaveBeenCalledWith({
          header: "user-agent",
          length: 2001,
          ip: "127.0.0.1",
          path: "/api/synthetic",
        });
      expect(next).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["POST", "GET"])(
    "monitors text/html on %s without blocking",
    (method) => {
      middleware.use(
        request({ method, headers: { "content-type": "text/html" } }),
        response,
        next,
      );
      expect(logs.contentType).toHaveBeenCalledTimes(method === "POST" ? 1 : 0);
      if (method === "POST")
        expect(logs.contentType).toHaveBeenCalledWith({
          contentType: "text/html",
          method: "POST",
          ip: "127.0.0.1",
          path: "/api/synthetic",
        });
      expect(next).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["/api/upload", "/api/webhooks", "/api/docs"])(
    "skips all monitoring under %s",
    (path) => {
      middleware.use(
        request({
          path: `${path}/synthetic`,
          query: { note: threats[0][1] },
          headers: {
            "user-agent": "s".repeat(2001) + "\r\n",
            "content-type": "text/html",
          },
        }),
        response,
        next,
      );
      expect(next).toHaveBeenCalledTimes(1);
      expectNoLogs();
    },
  );

  it("logs an unexpected monitoring error and continues once", () => {
    const error = new Error("synthetic monitoring failure");
    const req = request();
    Object.defineProperty(req, "query", {
      get: () => {
        throw error;
      },
    });
    expect(() => middleware.use(req, response, next)).not.toThrow();
    expect(logs.error).toHaveBeenCalledWith(
      "Security monitoring error:",
      error,
    );
    expect(next).toHaveBeenCalledTimes(1);
  });

  describe.each(["body", "params"])("inspection scope excludes %s", (part) => {
    it.each(threats)(
      "ignores %s values without logging or rejecting",
      (_name, value) => {
        expect(() =>
          middleware.use(request({ [part]: { note: value } }), response, next),
        ).not.toThrow();
        expect(next).toHaveBeenCalledTimes(1);
        expectNoLogs();
      },
    );
  });
});
