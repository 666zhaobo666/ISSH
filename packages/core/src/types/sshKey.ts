/** A managed SSH private key stored in the local key vault (and synced for VIP). */
export interface SshKey {
  id: string;
  /** 备注/名称，用于区分不同密钥 */
  name: string;
  /** OpenSSH 私钥内容（-----BEGIN ... PRIVATE KEY-----） */
  privateKey: string;
  /** OpenSSH 公钥（ssh-ed25519 AAAA... comment）；导入的私钥可能没有，可为空 */
  publicKey?: string;
  /** 私钥密码（可选） */
  passphrase?: string;
  createdAt: number;
  updatedAt: number;
}
