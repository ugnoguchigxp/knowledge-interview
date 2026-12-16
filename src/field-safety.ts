/** 秘密情報の入力欄らしいラベル。 */
export function looksSecretLabel(text: string): boolean {
  const label = text.normalize('NFKC');
  return /PIN|Pin[A-Z]/u.test(label) || /パスワード|暗証|(?<![a-z])PIN|PIN(?![a-z])|pincode|ピン番号|トークン|認証コード|確認コード|ワンタイム|シークレット|password|passcode|passphrase|secret|api[ _-]?key|access[ _-]?key|token|\botp\b/iu
    .test(label);
}

/** ●●●● のように伏字で表示された値。 */
export function looksMaskedText(text: string): boolean {
  const compact = text.normalize('NFKC').replace(/\s/g, '');
  return compact.length >= 4 && /^(?:[●•*・∙⦁◦·]|\u26AB|\uFE0E)+$/u.test(compact);
}
