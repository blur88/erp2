export class ThreatPatterns {
  // High-risk SQL injection patterns - avoid false positives
  static readonly CRITICAL_SQL_PATTERNS = [
    /\b(UNION\s+SELECT|DROP\s+TABLE|DELETE\s+FROM)\b/im,
    /('\s*OR\s*'[^']*'\s*=\s*'|'\s*OR\s*1\s*=\s*1)/im,
    /(;\s*(DROP|DELETE|UPDATE|INSERT|CREATE))\b/im,
    /\b(EXEC|EXECUTE)\s*\(/im,
  ];

  // NoSQL injection - specific operators only
  static readonly CRITICAL_NOSQL_PATTERNS = [
    /\$where.*function/im,
    /\$regex.*\.\*/im,
    /\$ne.*null/im,
  ];
}
