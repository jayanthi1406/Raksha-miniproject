export type FraudInputType = 'SMS' | 'URL' | 'CALLER';
export type FraudRiskLevel = 'SAFE' | 'SUSPICIOUS' | 'HIGH_RISK';

export interface FraudAnalysis {
  risk_level: FraudRiskLevel;
  risk_score: number;
  title: string;
  severity: string;
  triggers: string[];
  explanation: string;
  recommendation: string;
}

const officialDomains = [
  'karnataka.gov.in', 'gov.in', 'nic.in', 'cybercrime.gov.in', 'ksp.karnataka.gov.in',
  'incometax.gov.in', 'uidai.gov.in', 'onlinesbi.sbi', 'sbi.co.in', 'hdfcbank.com',
  'icicibank.com', 'axisbank.com', 'kotak.com', 'pnbindia.in', 'canarabank.com',
  'goindigo.in', 'airindia.com', 'irctc.co.in', 'ksrtc.in', 'paytm.com', 'phonepe.com',
  'amazon.in', 'amazon.com', 'flipkart.com', 'paypal.com',
];

function trustedHost(host: string): boolean {
  const normalized = host.toLowerCase().replace(/^www\./, '');
  return officialDomains.some((domain) => normalized === domain || normalized.endsWith(`.${domain}`));
}

export function analyzeFraudInput(inputType: FraudInputType, input: string): FraudAnalysis {
  const text = input.trim();
  const lower = text.toLowerCase();
  const triggers: string[] = [];
  let score = 0;

  if (/(call\s*bomber|sms\s*bomber|bombitup|barrage of|flood of otps|multiple otps|continuous otps|otp bomb)/i.test(text)) {
    return {
      risk_level: 'HIGH_RISK', risk_score: 95, title: 'CALL / SMS BOMBER PATTERN DETECTED',
      severity: 'High-threat notification flooding pattern',
      triggers: ['Automated multi-service flooding pattern', 'Possible notification-flooding attack'],
      explanation: 'The text describes a rapid unsolicited call or SMS/OTP flood. This is a pattern warning, not confirmation that an attack is active.',
      recommendation: 'Check bank activity through official channels, do not share OTPs, silence unknown senders if needed, and report suspected cyber fraud to 1930.',
    };
  }

  const urlCandidates = text.match(/(?:https?:\/\/[^\s<>"']+)|(?:[a-zA-Z0-9-]+\.[a-zA-Z0-9.-]+(?:\/[^\s<>"']*)?)/gi) || [];
  const uniqueUrls = [...new Set(urlCandidates.map((value) => value.replace(/[.,;:()]+$/, '')))];
  let verifiedOfficial = false;
  let maliciousUrl = false;

  for (const candidate of uniqueUrls) {
    let parsed: URL;
    try {
      parsed = new URL(/^https?:\/\//i.test(candidate) ? candidate : `http://${candidate}`);
    } catch {
      score += 20;
      triggers.push('Malformed or ambiguous URL');
      maliciousUrl = true;
      continue;
    }
    const host = parsed.hostname.toLowerCase();
    const isHttps = parsed.protocol === 'https:';
    if (isHttps && trustedHost(host)) {
      verifiedOfficial = true;
      continue;
    }

    maliciousUrl = true;
    if (/^(\d{1,3}\.){3}\d{1,3}$/.test(host)) { score += 60; triggers.push('Direct IP address used as host'); }
    if (/\.(top|xyz|live|click|loan|cam|vip|buzz|download|icu|gq|tk|ml|ga)$/i.test(host)) { score += 55; triggers.push('High-risk top-level domain'); }
    if (/(sbi|hdfc|icici|axis|kotak|bank|paytm|phonepe|paypal|paypa1|amazon|amaz0n|flipkart|bescom|cesc|aadhaar|uidai|kyc)/i.test(host)) { score += 45; triggers.push('Financial or institutional brand used in an unverified domain'); }
    if (/\.(apk|exe|scr|bat)$/i.test(parsed.pathname) || /\.(apk|exe|scr|bat)(?:\?|$)/i.test(candidate)) { score += 70; triggers.push('Executable or APK download link'); }
    if (/(login|signin|verify|account|secure|update|restore|unlock|kyc|pan|refund|wallet)/i.test(`${host}${parsed.pathname}`)) { score += 25; triggers.push('Credential or account-action wording in URL'); }
    if (!isHttps) { score += 20; triggers.push('Unencrypted HTTP link'); }
    if (/(token=|session=|pass=|key=|pin=|otp=)/i.test(parsed.search)) { score += 15; triggers.push('Sensitive-looking query parameter'); }
  }

  if (/(urgent|immediately|within 24 hrs|tonight|disconnected tonight|account will be blocked|deactivated|penalty)/i.test(text)) {
    score += 40; triggers.push('Urgency or threat of service/account termination');
  }
  if (/(electricity officer|cesc officer|bescom officer|previous bill was not updated|call\s*at\s*\+?\d{10,})/i.test(text)) {
    score += 45; triggers.push('Utility impersonation or personal-number payment request');
  }
  if (/(update pan|update kyc|kyc verification|pan card|bank account will be|aadhaar update)/i.test(text)) {
    score += 40; triggers.push('Identity or banking credential solicitation');
  }
  if (/(part-time job|earn ₹|earn rs|like youtube|rating google|daily income|telegram coordinator|prepaid task)/i.test(text)) {
    score += 50; triggers.push('Task or prepayment job-scam pattern');
  }
  if (/(kbc lottery|won ₹|won rs|lucky draw|selected as winner|claim prize)/i.test(text)) {
    score += 50; triggers.push('Lottery or prize advance-fee pattern');
  }
  if (inputType === 'CALLER' && /(\+234|\+252|\+260|\+248|\+881|\+882)/.test(text) && /(missed call|one.?ring|callback|call back)/i.test(text)) {
    score += 88; triggers.push('Wangiri-style international callback pattern');
  }
  if (inputType === 'CALLER' && /(digital arrest|press 9|linked to .* illegal sims|crime branch investigator|arrest warrant)/i.test(text)) {
    score += 75; triggers.push('Impersonation or digital-arrest coercion pattern');
  }

  if (verifiedOfficial && !maliciousUrl && triggers.length === 0) {
    return {
      risk_level: 'SAFE', risk_score: 2, title: 'OFFICIAL DOMAIN PATTERN RECOGNIZED',
      severity: 'Listed domain; still verify the exact address',
      triggers: ['HTTPS domain matches the local allowlist'],
      explanation: 'The link matches a domain in the app’s static allowlist. This is not a live reputation check and does not guarantee the page is safe.',
      recommendation: 'Check the full domain in the address bar and never share passwords or OTPs from an unsolicited message.',
    };
  }

  const isLegitOtp = /is your (one-time|otp|verification passcode) for.*(₹|\$|store|transaction).*(valid for|do not share)/i.test(text)
    && !/(deactivated|disconnected|update kyc|within 24|penalty)/i.test(text);
  const isLegitFlight = /flight.*(confirmed|terminal|gate|web check-in).*(have a pleasant flight|safe travels)/i.test(text)
    && !/(apk|update-pan|deactivated)/i.test(text);
  if ((isLegitOtp || isLegitFlight) && !maliciousUrl) {
    return {
      risk_level: 'SAFE', risk_score: 4, title: 'LIKELY LEGITIMATE MESSAGE PATTERN',
      severity: isLegitOtp ? 'Transactional OTP wording' : 'Travel confirmation wording',
      triggers: ['Recognized low-risk message pattern', 'No suspicious URL detected'],
      explanation: 'The message resembles a standard transaction or travel notification. The sender itself has not been verified.',
      recommendation: 'Never share an OTP with anyone, including someone claiming to represent a bank or service.',
    };
  }

  score = Math.min(99, score + ((maliciousUrl && triggers.some((item) => item.includes('Urgency') || item.includes('credential'))) ? 20 : 0));
  const risk_level: FraudRiskLevel = score >= 60 ? 'HIGH_RISK' : score >= 25 ? 'SUSPICIOUS' : 'SAFE';
  const title = maliciousUrl
    ? (score >= 60 ? 'HIGH-RISK PHISHING OR MALWARE INDICATORS' : 'SUSPICIOUS UNVERIFIED LINK')
    : risk_level === 'HIGH_RISK' ? 'HIGH-RISK FRAUD PATTERN'
      : risk_level === 'SUSPICIOUS' ? 'SUSPICIOUS COMMUNICATION PATTERN' : 'NO OBVIOUS THREATS DETECTED';
  const recommendation = risk_level === 'HIGH_RISK'
    ? 'Do not open links, install files, share credentials, or transfer money. Verify through the organisation’s official app or website. Report suspected cyber fraud to 1930.'
    : risk_level === 'SUSPICIOUS'
      ? 'Verify the sender independently. Do not click links or share passwords, PINs, or OTPs.'
      : 'No known rule matched this input. That does not prove it is safe; verify the sender and destination independently.';

  return {
    risk_level, risk_score: Math.min(score, 99), title,
    severity: risk_level === 'HIGH_RISK' ? 'Multiple or high-risk indicators' : risk_level === 'SUSPICIOUS' ? 'Unverified origins or pressure indicators' : 'No obvious heuristic indicators',
    triggers: [...new Set(triggers)],
    explanation: triggers.length
      ? `The rule-based scanner found: ${[...new Set(triggers)].join('; ')}. This is a heuristic assessment, not a live threat-intelligence lookup.`
      : 'No known phishing keywords, deceptive domains, caller patterns, or executable links were detected.',
    recommendation,
  };
}
