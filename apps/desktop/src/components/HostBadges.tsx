import type { HostConfig } from '@issh/core';

export interface OsOption {
  id: string;
  label: string;
  keywords: string;
}

export interface CountryOption {
  code: string;
  label: string;
  keywords: string;
}

export const OS_OPTIONS: OsOption[] = [
  { id: '', label: '自动识别', keywords: 'auto zidong 自动' },
  { id: 'aix', label: 'AIX', keywords: 'aix ibm unix' },
  { id: 'alibaba', label: 'Alibaba Cloud Linux', keywords: 'alibaba alinux aliyun 阿里云' },
  { id: 'alma', label: 'AlmaLinux', keywords: 'alma almalinux' },
  { id: 'alpine', label: 'Alpine Linux', keywords: 'alpine musl' },
  { id: 'amazon', label: 'Amazon Linux', keywords: 'amazon aws ec2 amzn 亚马逊' },
  { id: 'anolis', label: 'Anolis OS', keywords: 'anolis openanolis 龙蜥' },
  { id: 'arch', label: 'Arch Linux', keywords: 'arch endeavour' },
  { id: 'azure', label: 'Azure Linux', keywords: 'azure mariner microsoft 微软云' },
  { id: 'centos', label: 'CentOS', keywords: 'centos stream' },
  { id: 'debian', label: 'Debian', keywords: 'debian deb bookworm bullseye trixie 德班' },
  { id: 'deepin', label: 'deepin / 统信 UOS', keywords: 'deepin uos 深度 统信' },
  { id: 'elementary', label: 'elementary OS', keywords: 'elementary eos' },
  { id: 'fedora', label: 'Fedora', keywords: 'fedora' },
  { id: 'fnos', label: 'fnOS (飞牛 NAS)', keywords: 'fnos feiniu nas 飞牛' },
  { id: 'freebsd', label: 'FreeBSD / BSD', keywords: 'freebsd openbsd netbsd bsd' },
  { id: 'gentoo', label: 'Gentoo', keywords: 'gentoo' },
  { id: 'kali', label: 'Kali Linux', keywords: 'kali security pentest' },
  { id: 'kylin', label: 'Kylin (银河麒麟)', keywords: 'kylin ukylin 麒麟 银河麒麟' },
  { id: 'linux', label: 'Linux', keywords: 'linux server unix 通用' },
  { id: 'mint', label: 'Linux Mint', keywords: 'mint linuxmint' },
  { id: 'macos', label: 'macOS / Darwin', keywords: 'macos darwin apple mac 苹果' },
  { id: 'manjaro', label: 'Manjaro', keywords: 'manjaro arch' },
  { id: 'nixos', label: 'NixOS', keywords: 'nix nixos' },
  { id: 'openeuler', label: 'openEuler (欧拉)', keywords: 'openeuler euler huawei 欧拉 华为' },
  { id: 'opensuse', label: 'openSUSE / SUSE', keywords: 'suse opensuse sles' },
  { id: 'openwrt', label: 'OpenWrt / 软路由', keywords: 'openwrt immortalwrt router 软路由 路由' },
  { id: 'oracle', label: 'Oracle Linux', keywords: 'oracle ol' },
  { id: 'proxmox', label: 'Proxmox VE (PVE)', keywords: 'proxmox pve 虚拟化' },
  { id: 'raspbian', label: 'Raspberry Pi OS', keywords: 'raspberry raspbian pi 树莓派' },
  { id: 'redhat', label: 'Red Hat (RHEL)', keywords: 'redhat rhel 红帽' },
  { id: 'rocky', label: 'Rocky Linux', keywords: 'rocky' },
  { id: 'synology', label: 'Synology (群晖 NAS)', keywords: 'synology dsm nas 群晖' },
  { id: 'tencent', label: 'TencentOS', keywords: 'tencent tlinux 腾讯 腾讯云' },
  { id: 'truenas', label: 'TrueNAS / Unraid', keywords: 'truenas unraid nas' },
  { id: 'ubuntu', label: 'Ubuntu', keywords: 'ubuntu ubu jammy noble 乌班图' },
  { id: 'windows', label: 'Windows Server', keywords: 'windows win server' },
  { id: 'docker', label: 'Docker / 容器', keywords: 'docker container podman k8s 容器' },
  { id: 'router', label: '交换机 / 路由器', keywords: 'router switch cisco huawei h3c 交换机 路由器' },
  { id: 'serial', label: '串口 (Serial)', keywords: 'serial com uart rs232 串口 嵌入式' },
];

export const COUNTRY_OPTIONS: CountryOption[] = [
  { code: '', label: '自动识别 / 无', keywords: 'auto none wu 自动 无' },
  { code: 'CN', label: 'CN 中国大陆', keywords: 'cn china zhongguo beijing shanghai guangzhou shenzhen hangzhou 中国 国内 北京 上海 广州 深圳 杭州 成都 南京' },
  { code: 'HK', label: 'HK 中国香港', keywords: 'hk hongkong xianggang 香港 港机' },
  { code: 'MO', label: 'MO 中国澳门', keywords: 'mo macau aomen 澳门' },
  { code: 'TW', label: 'TW 中国台湾', keywords: 'tw taiwan taipei 台湾 台北 彰化' },
  { code: 'JP', label: 'JP 日本', keywords: 'jp japan tokyo osaka riben 日本 东京 大阪 樱花' },
  { code: 'SG', label: 'SG 新加坡', keywords: 'sg singapore xinjiapo 新加坡 狮城' },
  { code: 'KR', label: 'KR 韩国', keywords: 'kr korea seoul hanguo 韩国 首尔 春川' },
  { code: 'US', label: 'US 美国', keywords: 'us usa america la losangeles silicon sanjose seattle newyork dallas miami 美国 美西 美东 洛杉矶 硅谷 圣何塞 西雅图 纽约 达拉斯 凤凰城' },
  { code: 'GB', label: 'GB 英国', keywords: 'gb uk britain england london yingguo 英国 伦敦' },
  { code: 'DE', label: 'DE 德国', keywords: 'de germany frankfurt berlin deguo 德国 法兰克福 柏林 纽伦堡' },
  { code: 'FR', label: 'FR 法国', keywords: 'fr france paris faguo 法国 巴黎 马赛' },
  { code: 'NL', label: 'NL 荷兰', keywords: 'nl netherlands amsterdam helan 荷兰 阿姆斯特丹' },
  { code: 'CA', label: 'CA 加拿大', keywords: 'ca canada toronto vancouver montreal jianada 加拿大 多伦多 温哥华 蒙特利尔' },
  { code: 'AU', label: 'AU 澳大利亚', keywords: 'au australia sydney melbourne perth 澳大利亚 澳洲 悉尼 墨尔本' },
  { code: 'RU', label: 'RU 俄罗斯', keywords: 'ru russia moscow khabarovsk eluosi 俄罗斯 莫斯科 伯力 圣彼得堡' },
  { code: 'LU', label: 'LU 卢森堡', keywords: 'lu luxembourg lusenbao 卢森堡' },
  { code: 'CH', label: 'CH 瑞士', keywords: 'ch switzerland zurich ruishi 瑞士 苏黎世' },
  { code: 'SE', label: 'SE 瑞典', keywords: 'se sweden stockholm ruidian 瑞典 斯德哥尔摩' },
  { code: 'FI', label: 'FI 芬兰', keywords: 'fi finland helsinki fenlan 芬兰 赫尔辛基' },
  { code: 'NO', label: 'NO 挪威', keywords: 'no norway oslo nuowei 挪威 奥斯陆' },
  { code: 'DK', label: 'DK 丹麦', keywords: 'dk denmark copenhagen danmai 丹麦 哥本哈根' },
  { code: 'PL', label: 'PL 波兰', keywords: 'pl poland warsaw bolan 波兰 华沙' },
  { code: 'IT', label: 'IT 意大利', keywords: 'it italy milan rome yidali 意大利 米兰 罗马' },
  { code: 'ES', label: 'ES 西班牙', keywords: 'es spain madrid xibanya 西班牙 马德里' },
  { code: 'PT', label: 'PT 葡萄牙', keywords: 'pt portugal lisbon putaoya 葡萄牙 里斯本' },
  { code: 'IE', label: 'IE 爱尔兰', keywords: 'ie ireland dublin aierlan 爱尔兰 都柏林' },
  { code: 'AT', label: 'AT 奥地利', keywords: 'at austria vienna aodili 奥地利 维也纳' },
  { code: 'BE', label: 'BE 比利时', keywords: 'be belgium brussels bilishi 比利时 布鲁塞尔' },
  { code: 'CZ', label: 'CZ 捷克', keywords: 'cz czech prague jieke 捷克 布拉格' },
  { code: 'UA', label: 'UA 乌克兰', keywords: 'ua ukraine kyiv wukelan 乌克兰 基辅' },
  { code: 'RO', label: 'RO 罗马尼亚', keywords: 'ro romania bucharest luomaniya 罗马尼亚' },
  { code: 'BG', label: 'BG 保加利亚', keywords: 'bg bulgaria sofia baojialiya 保加利亚' },
  { code: 'TR', label: 'TR 土耳其', keywords: 'tr turkey istanbul tuerqi 土耳其 伊斯坦布尔' },
  { code: 'AE', label: 'AE 阿联酋', keywords: 'ae uae dubai alianqiu 阿联酋 迪拜' },
  { code: 'IL', label: 'IL 以色列', keywords: 'il israel telaviv yiselie 以色列' },
  { code: 'IN', label: 'IN 印度', keywords: 'in india mumbai bangalore yindu 印度 孟买 班加罗尔' },
  { code: 'MY', label: 'MY 马来西亚', keywords: 'my malaysia kualalumpur malaixiya 马来西亚 吉隆坡' },
  { code: 'TH', label: 'TH 泰国', keywords: 'th thailand bangkok taiguo 泰国 曼谷' },
  { code: 'VN', label: 'VN 越南', keywords: 'vn vietnam hanoi hochiminh yuenan 越南 河内 胡志明' },
  { code: 'ID', label: 'ID 印度尼西亚', keywords: 'id indonesia jakarta yinni 印尼 印度尼西亚 雅加达' },
  { code: 'PH', label: 'PH 菲律宾', keywords: 'ph philippines manila feilvbin 菲律宾 马尼拉' },
  { code: 'NZ', label: 'NZ 新西兰', keywords: 'nz newzealand auckland xinxilan 新西兰 奥克兰' },
  { code: 'BR', label: 'BR 巴西', keywords: 'br brazil saopaulo baxi 巴西 圣保罗' },
  { code: 'MX', label: 'MX 墨西哥', keywords: 'mx mexico moxige 墨西哥' },
  { code: 'CL', label: 'CL 智利', keywords: 'cl chile santiago zhili 智利' },
  { code: 'AR', label: 'AR 阿根廷', keywords: 'ar argentina agenting 阿根廷' },
  { code: 'ZA', label: 'ZA 南非', keywords: 'za southafrica johannesburg nanfei 南非 约翰内斯堡' },
];

export function inferOsType(osName?: string): string | undefined {
  if (!osName) return undefined;
  const s = osName.toLowerCase();
  if (s.includes('debian')) return 'debian';
  if (s.includes('ubuntu')) return 'ubuntu';
  if (s.includes('centos')) return 'centos';
  if (s.includes('rocky')) return 'rocky';
  if (s.includes('alma')) return 'alma';
  if (s.includes('fedora')) return 'fedora';
  if (s.includes('red hat') || s.includes('rhel')) return 'redhat';
  if (s.includes('alpine')) return 'alpine';
  if (s.includes('manjaro')) return 'manjaro';
  if (s.includes('arch')) return 'arch';
  if (s.includes('mint')) return 'mint';
  if (s.includes('openeuler') || s.includes('euler')) return 'openeuler';
  if (s.includes('anolis') || s.includes('alibaba cloud')) return 'anolis';
  if (s.includes('deepin') || s.includes('uos')) return 'deepin';
  if (s.includes('proxmox') || s.includes('pve')) return 'proxmox';
  if (s.includes('raspbian') || s.includes('raspberry')) return 'raspbian';
  if (s.includes('truenas') || s.includes('unraid')) return 'truenas';
  if (s.includes('suse')) return 'opensuse';
  if (s.includes('oracle')) return 'oracle';
  if (s.includes('kali')) return 'kali';
  if (s.includes('gentoo')) return 'gentoo';
  if (s.includes('nixos') || s.includes('nix')) return 'nixos';
  if (s.includes('freebsd') || s.includes('openbsd') || s.includes('netbsd')) return 'freebsd';
  if (s.includes('openwrt') || s.includes('immortalwrt')) return 'openwrt';
  if (s.includes('synology') || s.includes('dsm')) return 'synology';
  if (s.includes('darwin') || s.includes('macos')) return 'macos';
  if (s.includes('windows')) return 'windows';
  return 'linux';
}

export function inferCountryFromTimezone(tz?: string): string | undefined {
  if (!tz) return undefined;
  const t = tz.toLowerCase();
  if (t.startsWith('asia/shanghai') || t.startsWith('asia/chongqing') || t.startsWith('asia/harbin') || t.startsWith('asia/urumqi')) return 'CN';
  if (t.startsWith('asia/hong_kong')) return 'HK';
  if (t.startsWith('asia/macau')) return 'MO';
  if (t.startsWith('asia/taipei')) return 'TW';
  if (t.startsWith('asia/tokyo')) return 'JP';
  if (t.startsWith('asia/seoul')) return 'KR';
  if (t.startsWith('asia/singapore')) return 'SG';
  if (t.startsWith('asia/kuala_lumpur')) return 'MY';
  if (t.startsWith('asia/bangkok')) return 'TH';
  if (t.startsWith('asia/ho_chi_minh') || t.startsWith('asia/saigon')) return 'VN';
  if (t.startsWith('asia/jakarta')) return 'ID';
  if (t.startsWith('asia/manila')) return 'PH';
  if (t.startsWith('asia/kolkata') || t.startsWith('asia/calcutta')) return 'IN';
  if (t.startsWith('asia/dubai')) return 'AE';
  if (t.startsWith('asia/jerusalem')) return 'IL';
  if (t.startsWith('america/los_angeles') || t.startsWith('america/new_york') || t.startsWith('america/chicago') || t.startsWith('america/denver') || t.startsWith('america/anchorage') || t.startsWith('america/honolulu') || t.startsWith('america/phoenix')) return 'US';
  if (t.startsWith('america/toronto') || t.startsWith('america/vancouver') || t.startsWith('america/montreal')) return 'CA';
  if (t.startsWith('america/sao_paulo')) return 'BR';
  if (t.startsWith('america/mexico_city')) return 'MX';
  if (t.startsWith('america/santiago')) return 'CL';
  if (t.startsWith('america/argentina')) return 'AR';
  if (t.startsWith('europe/london')) return 'GB';
  if (t.startsWith('europe/berlin')) return 'DE';
  if (t.startsWith('europe/paris')) return 'FR';
  if (t.startsWith('europe/amsterdam')) return 'NL';
  if (t.startsWith('europe/moscow') || t.startsWith('asia/vladivostok')) return 'RU';
  if (t.startsWith('europe/luxembourg')) return 'LU';
  if (t.startsWith('europe/zurich')) return 'CH';
  if (t.startsWith('europe/stockholm')) return 'SE';
  if (t.startsWith('europe/helsinki')) return 'FI';
  if (t.startsWith('europe/oslo')) return 'NO';
  if (t.startsWith('europe/copenhagen')) return 'DK';
  if (t.startsWith('europe/warsaw')) return 'PL';
  if (t.startsWith('europe/rome')) return 'IT';
  if (t.startsWith('europe/madrid')) return 'ES';
  if (t.startsWith('europe/lisbon')) return 'PT';
  if (t.startsWith('europe/dublin')) return 'IE';
  if (t.startsWith('europe/vienna')) return 'AT';
  if (t.startsWith('europe/brussels')) return 'BE';
  if (t.startsWith('europe/prague')) return 'CZ';
  if (t.startsWith('europe/kyiv') || t.startsWith('europe/kiev')) return 'UA';
  if (t.startsWith('europe/bucharest')) return 'RO';
  if (t.startsWith('europe/sofia')) return 'BG';
  if (t.startsWith('europe/istanbul')) return 'TR';
  if (t.startsWith('australia/')) return 'AU';
  if (t.startsWith('pacific/auckland')) return 'NZ';
  if (t.startsWith('africa/johannesburg')) return 'ZA';
  return undefined;
}

export function inferCountryCode(host: Pick<HostConfig, 'name' | 'countryCode' | 'tags'>): string {
  if (host.countryCode) return host.countryCode.toUpperCase();
  const hay = `${host.name} ${(host.tags ?? []).join(' ')}`.toUpperCase();
  if (/(^|[^A-Z])HK([^A-Z]|$)|香港/.test(hay)) return 'HK';
  if (/(^|[^A-Z])MO([^A-Z]|$)|澳门/.test(hay)) return 'MO';
  if (/(^|[^A-Z])JP([^A-Z]|$)|日本|东京|大阪|TOKYO|OSAKA/.test(hay)) return 'JP';
  if (/(^|[^A-Z])US([^A-Z]|$)|美国|美西|美东|洛杉矶|硅谷|西雅图|LA/.test(hay)) return 'US';
  if (/(^|[^A-Z])SG([^A-Z]|$)|新加坡|狮城/.test(hay)) return 'SG';
  if (/(^|[^A-Z])TW([^A-Z]|$)|台湾|台北/.test(hay)) return 'TW';
  if (/(^|[^A-Z])KR([^A-Z]|$)|韩国|首尔/.test(hay)) return 'KR';
  if (/(^|[^A-Z])DE([^A-Z]|$)|德国|法兰克福/.test(hay)) return 'DE';
  if (/(^|[^A-Z])GB([^A-Z]|$)|UK|英国|伦敦/.test(hay)) return 'GB';
  if (/(^|[^A-Z])FR([^A-Z]|$)|法国|巴黎/.test(hay)) return 'FR';
  if (/(^|[^A-Z])NL([^A-Z]|$)|荷兰|阿姆斯特丹/.test(hay)) return 'NL';
  if (/(^|[^A-Z])RU([^A-Z]|$)|俄罗斯|莫斯科|伯力/.test(hay)) return 'RU';
  if (/(^|[^A-Z])CA([^A-Z]|$)|加拿大|多伦多|温哥华/.test(hay)) return 'CA';
  if (/(^|[^A-Z])AU([^A-Z]|$)|澳大利亚|澳洲|悉尼/.test(hay)) return 'AU';
  if (/(^|[^A-Z])LU([^A-Z]|$)|卢森堡/.test(hay)) return 'LU';
  if (/(^|[^A-Z])CH([^A-Z]|$)|瑞士|苏黎世/.test(hay)) return 'CH';
  if (/(^|[^A-Z])SE([^A-Z]|$)|瑞典/.test(hay)) return 'SE';
  if (/(^|[^A-Z])FI([^A-Z]|$)|芬兰/.test(hay)) return 'FI';
  if (/(^|[^A-Z])TR([^A-Z]|$)|土耳其/.test(hay)) return 'TR';
  if (/(^|[^A-Z])CN([^A-Z]|$)|中国|北京|上海|广州|深圳|杭州|国内/.test(hay)) return 'CN';
  return '';
}

/** Crisp 18x12 inline SVG country flag (uniform across Windows, Android, Web). */
export function CountryFlagSvg({ code }: { code: string }) {
  const c = code.toUpperCase();
  if (!c) {
    return (
      <span className="flex h-full w-full items-center justify-center bg-slate-800 text-[8px] text-slate-400">
        —
      </span>
    );
  }

  switch (c) {
    case 'US':
      return (
        <svg viewBox="0 0 18 12" className="h-full w-full">
          <rect width="18" height="12" fill="#b91c1c" />
          <rect y="2" width="18" height="1.5" fill="#fff" />
          <rect y="5" width="18" height="1.5" fill="#fff" />
          <rect y="8" width="18" height="1.5" fill="#fff" />
          <rect y="10.5" width="18" height="1.5" fill="#fff" />
          <rect width="8" height="6.5" fill="#1e3a8a" />
          <circle cx="2" cy="2" r="0.7" fill="#fff" />
          <circle cx="4.5" cy="2" r="0.7" fill="#fff" />
          <circle cx="6.5" cy="2" r="0.7" fill="#fff" />
          <circle cx="3.2" cy="4.2" r="0.7" fill="#fff" />
          <circle cx="5.5" cy="4.2" r="0.7" fill="#fff" />
        </svg>
      );
    case 'JP':
      return (
        <svg viewBox="0 0 18 12" className="h-full w-full">
          <rect width="18" height="12" fill="#f8fafc" />
          <circle cx="9" cy="6" r="3.4" fill="#dc2626" />
        </svg>
      );
    case 'HK':
      return (
        <svg viewBox="0 0 18 12" className="h-full w-full">
          <rect width="18" height="12" fill="#dc2626" />
          <circle cx="9" cy="6" r="2.6" fill="none" stroke="#fff" strokeWidth="1.2" strokeDasharray="1.8 1.2" />
          <circle cx="9" cy="6" r="0.9" fill="#fff" />
        </svg>
      );
    case 'MO':
      return (
        <svg viewBox="0 0 18 12" className="h-full w-full">
          <rect width="18" height="12" fill="#047857" />
          <circle cx="9" cy="6.5" r="2.6" fill="#fff" />
          <circle cx="9" cy="3" r="0.7" fill="#facc15" />
        </svg>
      );
    case 'TW':
      return (
        <svg viewBox="0 0 18 12" className="h-full w-full">
          <rect width="18" height="12" fill="#dc2626" />
          <rect width="9" height="6" fill="#1e3a8a" />
          <circle cx="4.5" cy="3" r="1.6" fill="#fff" />
        </svg>
      );
    case 'CN':
      return (
        <svg viewBox="0 0 18 12" className="h-full w-full">
          <rect width="18" height="12" fill="#dc2626" />
          <circle cx="4.2" cy="4.2" r="1.6" fill="#facc15" />
          <circle cx="7.4" cy="2.4" r="0.55" fill="#facc15" />
          <circle cx="8.2" cy="4.2" r="0.55" fill="#facc15" />
          <circle cx="7.4" cy="6" r="0.55" fill="#facc15" />
        </svg>
      );
    case 'SG':
      return (
        <svg viewBox="0 0 18 12" className="h-full w-full">
          <rect width="18" height="6" fill="#dc2626" />
          <rect y="6" width="18" height="6" fill="#f8fafc" />
          <circle cx="4.5" cy="3" r="1.8" fill="#fff" />
          <circle cx="5.3" cy="3" r="1.5" fill="#dc2626" />
        </svg>
      );
    case 'DE':
      return (
        <svg viewBox="0 0 18 12" className="h-full w-full">
          <rect width="18" height="4" fill="#111827" />
          <rect y="4" width="18" height="4" fill="#dc2626" />
          <rect y="8" width="18" height="4" fill="#facc15" />
        </svg>
      );
    case 'FR':
      return (
        <svg viewBox="0 0 18 12" className="h-full w-full">
          <rect width="6" height="12" fill="#1d4ed8" />
          <rect x="6" width="6" height="12" fill="#f8fafc" />
          <rect x="12" width="6" height="12" fill="#dc2626" />
        </svg>
      );
    case 'NL':
      return (
        <svg viewBox="0 0 18 12" className="h-full w-full">
          <rect width="18" height="4" fill="#dc2626" />
          <rect y="4" width="18" height="4" fill="#f8fafc" />
          <rect y="8" width="18" height="4" fill="#1d4ed8" />
        </svg>
      );
    case 'RU':
      return (
        <svg viewBox="0 0 18 12" className="h-full w-full">
          <rect width="18" height="4" fill="#f8fafc" />
          <rect y="4" width="18" height="4" fill="#2563eb" />
          <rect y="8" width="18" height="4" fill="#dc2626" />
        </svg>
      );
    case 'LU':
      return (
        <svg viewBox="0 0 18 12" className="h-full w-full">
          <rect width="18" height="4" fill="#dc2626" />
          <rect y="4" width="18" height="4" fill="#f8fafc" />
          <rect y="8" width="18" height="4" fill="#38bdf8" />
        </svg>
      );
    case 'GB':
      return (
        <svg viewBox="0 0 18 12" className="h-full w-full">
          <rect width="18" height="12" fill="#1e3a8a" />
          <path d="M0 0L18 12M18 0L0 12" stroke="#fff" strokeWidth="2" />
          <path d="M9 0V12M0 6H18" stroke="#fff" strokeWidth="3" />
          <path d="M9 0V12M0 6H18" stroke="#dc2626" strokeWidth="1.6" />
        </svg>
      );
    case 'KR':
      return (
        <svg viewBox="0 0 18 12" className="h-full w-full">
          <rect width="18" height="12" fill="#f8fafc" />
          <circle cx="9" cy="6" r="2.8" fill="#dc2626" />
          <path d="M6.2 6A2.8 2.8 0 0 0 11.8 6Z" fill="#2563eb" />
        </svg>
      );
    case 'CA':
      return (
        <svg viewBox="0 0 18 12" className="h-full w-full">
          <rect width="18" height="12" fill="#f8fafc" />
          <rect width="4.5" height="12" fill="#dc2626" />
          <rect x="13.5" width="4.5" height="12" fill="#dc2626" />
          <circle cx="9" cy="6" r="2.2" fill="#dc2626" />
        </svg>
      );
    case 'AU':
    case 'NZ':
      return (
        <svg viewBox="0 0 18 12" className="h-full w-full">
          <rect width="18" height="12" fill="#1e3a8a" />
          <rect width="8" height="6" fill="#1d4ed8" />
          <path d="M4 0V6M0 3H8" stroke="#fff" strokeWidth="1.4" />
          <path d="M4 0V6M0 3H8" stroke="#dc2626" strokeWidth="0.7" />
          <circle cx="13.5" cy="4" r="0.8" fill="#fff" />
          <circle cx="15" cy="7" r="0.8" fill="#fff" />
          <circle cx="12.5" cy="8.8" r="0.8" fill="#fff" />
        </svg>
      );
    case 'CH':
      return (
        <svg viewBox="0 0 18 12" className="h-full w-full">
          <rect width="18" height="12" fill="#dc2626" />
          <rect x="7.8" y="2.8" width="2.4" height="6.4" fill="#fff" />
          <rect x="5.8" y="4.8" width="6.4" height="2.4" fill="#fff" />
        </svg>
      );
    case 'SE':
      return (
        <svg viewBox="0 0 18 12" className="h-full w-full">
          <rect width="18" height="12" fill="#1d4ed8" />
          <rect x="5.5" width="2.2" height="12" fill="#facc15" />
          <rect y="4.9" width="18" height="2.2" fill="#facc15" />
        </svg>
      );
    case 'FI':
      return (
        <svg viewBox="0 0 18 12" className="h-full w-full">
          <rect width="18" height="12" fill="#f8fafc" />
          <rect x="5.5" width="2.5" height="12" fill="#1d4ed8" />
          <rect y="4.8" width="18" height="2.5" fill="#1d4ed8" />
        </svg>
      );
    case 'NO':
      return (
        <svg viewBox="0 0 18 12" className="h-full w-full">
          <rect width="18" height="12" fill="#dc2626" />
          <rect x="5" width="3" height="12" fill="#fff" />
          <rect y="4.5" width="18" height="3" fill="#fff" />
          <rect x="5.8" width="1.4" height="12" fill="#1e3a8a" />
          <rect y="5.3" width="18" height="1.4" fill="#1e3a8a" />
        </svg>
      );
    case 'DK':
      return (
        <svg viewBox="0 0 18 12" className="h-full w-full">
          <rect width="18" height="12" fill="#dc2626" />
          <rect x="5.5" width="2" height="12" fill="#fff" />
          <rect y="5" width="18" height="2" fill="#fff" />
        </svg>
      );
    case 'IT':
      return (
        <svg viewBox="0 0 18 12" className="h-full w-full">
          <rect width="6" height="12" fill="#16a34a" />
          <rect x="6" width="6" height="12" fill="#f8fafc" />
          <rect x="12" width="6" height="12" fill="#dc2626" />
        </svg>
      );
    case 'IE':
      return (
        <svg viewBox="0 0 18 12" className="h-full w-full">
          <rect width="6" height="12" fill="#16a34a" />
          <rect x="6" width="6" height="12" fill="#f8fafc" />
          <rect x="12" width="6" height="12" fill="#f97316" />
        </svg>
      );
    case 'BE':
      return (
        <svg viewBox="0 0 18 12" className="h-full w-full">
          <rect width="6" height="12" fill="#111827" />
          <rect x="6" width="6" height="12" fill="#facc15" />
          <rect x="12" width="6" height="12" fill="#dc2626" />
        </svg>
      );
    case 'PL':
      return (
        <svg viewBox="0 0 18 12" className="h-full w-full">
          <rect width="18" height="6" fill="#f8fafc" />
          <rect y="6" width="18" height="6" fill="#dc2626" />
        </svg>
      );
    case 'UA':
      return (
        <svg viewBox="0 0 18 12" className="h-full w-full">
          <rect width="18" height="6" fill="#2563eb" />
          <rect y="6" width="18" height="6" fill="#facc15" />
        </svg>
      );
    case 'AT':
      return (
        <svg viewBox="0 0 18 12" className="h-full w-full">
          <rect width="18" height="4" fill="#dc2626" />
          <rect y="4" width="18" height="4" fill="#f8fafc" />
          <rect y="8" width="18" height="4" fill="#dc2626" />
        </svg>
      );
    case 'ES':
      return (
        <svg viewBox="0 0 18 12" className="h-full w-full">
          <rect width="18" height="3" fill="#dc2626" />
          <rect y="3" width="18" height="6" fill="#facc15" />
          <rect y="9" width="18" height="3" fill="#dc2626" />
        </svg>
      );
    case 'TR':
      return (
        <svg viewBox="0 0 18 12" className="h-full w-full">
          <rect width="18" height="12" fill="#dc2626" />
          <circle cx="7.5" cy="6" r="2.6" fill="#fff" />
          <circle cx="8.3" cy="6" r="2.1" fill="#dc2626" />
          <circle cx="11.2" cy="6" r="0.9" fill="#fff" />
        </svg>
      );
    case 'IN':
      return (
        <svg viewBox="0 0 18 12" className="h-full w-full">
          <rect width="18" height="4" fill="#f97316" />
          <rect y="4" width="18" height="4" fill="#f8fafc" />
          <rect y="8" width="18" height="4" fill="#16a34a" />
          <circle cx="9" cy="6" r="1.2" fill="#1e3a8a" />
        </svg>
      );
    case 'BR':
      return (
        <svg viewBox="0 0 18 12" className="h-full w-full">
          <rect width="18" height="12" fill="#16a34a" />
          <polygon points="9,1.8 15.5,6 9,10.2 2.5,6" fill="#facc15" />
          <circle cx="9" cy="6" r="2" fill="#1e3a8a" />
        </svg>
      );
    case 'VN':
      return (
        <svg viewBox="0 0 18 12" className="h-full w-full">
          <rect width="18" height="12" fill="#dc2626" />
          <circle cx="9" cy="6" r="2.3" fill="#facc15" />
        </svg>
      );
    case 'ID':
      return (
        <svg viewBox="0 0 18 12" className="h-full w-full">
          <rect width="18" height="6" fill="#dc2626" />
          <rect y="6" width="18" height="6" fill="#f8fafc" />
        </svg>
      );
    default:
      return (
        <span className="flex h-full w-full items-center justify-center bg-slate-800 text-[7px] font-bold text-slate-200">
          {c}
        </span>
      );
  }
}

function MiniCountryFlag({ code }: { code: string }) {
  const c = code.toUpperCase();
  if (!c) return null;

  return (
    <span
      title={c}
      className="absolute -left-1 -top-1 flex h-[13px] w-[19px] overflow-hidden rounded-[3px] border border-black/40 shadow-sm ring-1 ring-white/25"
    >
      <CountryFlagSvg code={c} />
    </span>
  );
}

export function OsBrandSvg({ osType }: { osType?: string }) {
  const os = (osType || 'linux').toLowerCase();

  if (os === 'debian') {
    return (
      <svg viewBox="0 0 32 32" className="h-full w-full" fill="none">
        <rect width="32" height="32" rx="9" fill="#4c0519" />
        <path
          d="M17.5 8.5C12.2 8.5 8.5 12.2 8.5 17C8.5 21.6 12 24.5 16.2 24.5C19.8 24.5 22.5 22 22.5 18.6C22.5 15.6 20.3 13.6 17.6 13.6C15.2 13.6 13.6 15.2 13.6 17.2C13.6 18.9 14.9 20.1 16.5 20.1C17.8 20.1 18.7 19.2 18.7 18"
          stroke="#fb7185"
          strokeWidth="2.6"
          strokeLinecap="round"
        />
      </svg>
    );
  }

  if (os === 'ubuntu') {
    return (
      <svg viewBox="0 0 32 32" className="h-full w-full" fill="none">
        <rect width="32" height="32" rx="9" fill="#7c2d12" />
        <circle cx="16" cy="16" r="6.8" stroke="#fb923c" strokeWidth="2.4" />
        <circle cx="16" cy="8.2" r="2.2" fill="#fed7aa" />
        <circle cx="9.4" cy="19.8" r="2.2" fill="#fed7aa" />
        <circle cx="22.6" cy="19.8" r="2.2" fill="#fed7aa" />
      </svg>
    );
  }

  if (os === 'centos') {
    return (
      <svg viewBox="0 0 32 32" className="h-full w-full" fill="none">
        <rect width="32" height="32" rx="9" fill="#1e1b4b" />
        <rect x="8.5" y="8.5" width="6.5" height="6.5" rx="1.2" fill="#a855f7" />
        <rect x="17" y="8.5" width="6.5" height="6.5" rx="1.2" fill="#facc15" />
        <rect x="8.5" y="17" width="6.5" height="6.5" rx="1.2" fill="#22c55e" />
        <rect x="17" y="17" width="6.5" height="6.5" rx="1.2" fill="#38bdf8" />
      </svg>
    );
  }

  if (os === 'alpine') {
    return (
      <svg viewBox="0 0 32 32" className="h-full w-full" fill="none">
        <rect width="32" height="32" rx="9" fill="#0c4a6e" />
        <path d="M6 22L13 11L19 20L22.5 15L26 22H6Z" fill="#7dd3fc" />
      </svg>
    );
  }

  if (os === 'arch') {
    return (
      <svg viewBox="0 0 32 32" className="h-full w-full" fill="none">
        <rect width="32" height="32" rx="9" fill="#083344" />
        <path d="M16 7L24.5 24L18.8 21.5L16 15.5L13.2 21.5L7.5 24L16 7Z" fill="#22d3ee" />
      </svg>
    );
  }

  if (os === 'manjaro') {
    return (
      <svg viewBox="0 0 32 32" className="h-full w-full" fill="none">
        <rect width="32" height="32" rx="9" fill="#064e3b" />
        <path d="M8 8H18V12.5H12.5V24H8V8Z" fill="#34d399" />
        <path d="M14 14H18V24H14V14Z" fill="#34d399" />
        <path d="M19.5 8H24V24H19.5V8Z" fill="#34d399" />
      </svg>
    );
  }

  if (os === 'mint') {
    return (
      <svg viewBox="0 0 32 32" className="h-full w-full" fill="none">
        <rect width="32" height="32" rx="9" fill="#14532d" />
        <rect x="8" y="9" width="16" height="14" rx="5" stroke="#86efac" strokeWidth="2.2" />
        <path d="M12 13V19M15 15V19M19 15V19M15 15C15 13.8 19 13.8 19 15" stroke="#86efac" strokeWidth="2" strokeLinecap="round" />
      </svg>
    );
  }

  if (os === 'proxmox') {
    return (
      <svg viewBox="0 0 32 32" className="h-full w-full" fill="none">
        <rect width="32" height="32" rx="9" fill="#431407" />
        <path d="M9 10L16 16L9 22M23 10L16 16L23 22" stroke="#f97316" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }

  if (os === 'raspbian') {
    return (
      <svg viewBox="0 0 32 32" className="h-full w-full" fill="none">
        <rect width="32" height="32" rx="9" fill="#4c0519" />
        <circle cx="16" cy="18" r="6.5" fill="#e11d48" />
        <path d="M12 11.5C13.5 9.5 15.5 10.5 16 12C16.5 10.5 18.5 9.5 20 11.5" stroke="#4ade80" strokeWidth="2.2" strokeLinecap="round" />
      </svg>
    );
  }

  if (os === 'openeuler' || os === 'anolis' || os === 'deepin') {
    return (
      <svg viewBox="0 0 32 32" className="h-full w-full" fill="none">
        <rect width="32" height="32" rx="9" fill="#172554" />
        <circle cx="16" cy="16" r="7.5" stroke="#60a5fa" strokeWidth="2.4" />
        <circle cx="16" cy="16" r="3" fill="#93c5fd" />
      </svg>
    );
  }

  if (os === 'truenas') {
    return (
      <svg viewBox="0 0 32 32" className="h-full w-full" fill="none">
        <rect width="32" height="32" rx="9" fill="#0c4a6e" />
        <path d="M8 19C10 13 15 11 24 13C21 17 18 20 11 22" stroke="#38bdf8" strokeWidth="2.6" strokeLinecap="round" />
      </svg>
    );
  }

  if (os === 'rocky' || os === 'alma') {
    return (
      <svg viewBox="0 0 32 32" className="h-full w-full" fill="none">
        <rect width="32" height="32" rx="9" fill="#064e3b" />
        <circle cx="16" cy="16" r="8" stroke="#34d399" strokeWidth="2.4" />
        <path d="M11 20L17 13L22 18" stroke="#6ee7b7" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }

  if (os === 'redhat' || os === 'oracle') {
    return (
      <svg viewBox="0 0 32 32" className="h-full w-full" fill="none">
        <rect width="32" height="32" rx="9" fill="#450a0a" />
        <ellipse cx="16" cy="19.5" rx="9" ry="3.5" fill="#ef4444" />
        <path d="M11 18C11.5 13 13 11 16 11C19 11 20.5 13 21 18" fill="#dc2626" />
      </svg>
    );
  }

  if (os === 'fedora') {
    return (
      <svg viewBox="0 0 32 32" className="h-full w-full" fill="none">
        <rect width="32" height="32" rx="9" fill="#1e3a8a" />
        <circle cx="16" cy="16" r="8" stroke="#93c5fd" strokeWidth="2.4" />
        <path d="M16 12V20M13 16H19" stroke="#fff" strokeWidth="2.4" strokeLinecap="round" />
      </svg>
    );
  }

  if (os === 'opensuse') {
    return (
      <svg viewBox="0 0 32 32" className="h-full w-full" fill="none">
        <rect width="32" height="32" rx="9" fill="#14532d" />
        <circle cx="16" cy="16" r="7.5" stroke="#4ade80" strokeWidth="2.4" />
        <circle cx="19" cy="14" r="1.8" fill="#bbf7d0" />
      </svg>
    );
  }

  if (os === 'kali') {
    return (
      <svg viewBox="0 0 32 32" className="h-full w-full" fill="none">
        <rect width="32" height="32" rx="9" fill="#0f172a" />
        <path d="M9 21C11 14 16 10 23 11C19 14 17 17 21 21C17 20 14 21 9 21Z" fill="#38bdf8" />
      </svg>
    );
  }

  if (os === 'freebsd') {
    return (
      <svg viewBox="0 0 32 32" className="h-full w-full" fill="none">
        <rect width="32" height="32" rx="9" fill="#7f1d1d" />
        <circle cx="16" cy="17" r="7" fill="#ef4444" />
        <path d="M9 10L12.5 13M23 10L19.5 13" stroke="#fca5a5" strokeWidth="2.4" strokeLinecap="round" />
      </svg>
    );
  }

  if (os === 'openwrt') {
    return (
      <svg viewBox="0 0 32 32" className="h-full w-full" fill="none">
        <rect width="32" height="32" rx="9" fill="#164e63" />
        <circle cx="16" cy="17" r="6" stroke="#22d3ee" strokeWidth="2.4" />
        <path d="M16 7V11M10 10L12.5 12.5M22 10L19.5 12.5" stroke="#67e8f9" strokeWidth="2" strokeLinecap="round" />
      </svg>
    );
  }

  if (os === 'synology') {
    return (
      <svg viewBox="0 0 32 32" className="h-full w-full" fill="none">
        <rect width="32" height="32" rx="9" fill="#1e293b" />
        <rect x="8" y="9" width="16" height="5" rx="1.5" fill="#38bdf8" />
        <rect x="8" y="17" width="16" height="5" rx="1.5" fill="#94a3b8" />
        <circle cx="21" cy="11.5" r="1" fill="#0f172a" />
        <circle cx="21" cy="19.5" r="1" fill="#0f172a" />
      </svg>
    );
  }

  if (os === 'macos') {
    return (
      <svg viewBox="0 0 32 32" className="h-full w-full" fill="none">
        <rect width="32" height="32" rx="9" fill="#18181b" />
        <circle cx="16" cy="17.5" r="6.5" fill="#e4e4e7" />
        <path d="M16 11C16 8.5 18 7.5 19.5 7.5" stroke="#a1a1aa" strokeWidth="2.2" strokeLinecap="round" />
      </svg>
    );
  }

  if (os === 'windows') {
    return (
      <svg viewBox="0 0 32 32" className="h-full w-full" fill="none">
        <rect width="32" height="32" rx="9" fill="#0c4a6e" />
        <rect x="8" y="8" width="7" height="7" rx="1" fill="#38bdf8" />
        <rect x="17" y="8" width="7" height="7" rx="1" fill="#38bdf8" />
        <rect x="8" y="17" width="7" height="7" rx="1" fill="#38bdf8" />
        <rect x="17" y="17" width="7" height="7" rx="1" fill="#38bdf8" />
      </svg>
    );
  }

  if (os === 'docker') {
    return (
      <svg viewBox="0 0 32 32" className="h-full w-full" fill="none">
        <rect width="32" height="32" rx="9" fill="#075985" />
        <rect x="8" y="14" width="3.5" height="3.5" rx="0.6" fill="#38bdf8" />
        <rect x="12.5" y="14" width="3.5" height="3.5" rx="0.6" fill="#38bdf8" />
        <rect x="17" y="14" width="3.5" height="3.5" rx="0.6" fill="#38bdf8" />
        <rect x="12.5" y="9.5" width="3.5" height="3.5" rx="0.6" fill="#7dd3fc" />
        <path d="M7 19H24.5C24 22.5 20.5 24 15.5 24C10.5 24 7.5 22 7 19Z" fill="#0ea5e9" />
      </svg>
    );
  }

  if (os === 'aix') {
    return (
      <svg viewBox="0 0 32 32" className="h-full w-full" fill="none">
        <rect width="32" height="32" rx="9" fill="#4d7c0f" />
        <circle cx="16" cy="16" r="8.5" stroke="#ecfccb" strokeWidth="2" />
        <path d="M11 19.5L13.5 12.5L16 19.5M12 17.5H15M18 12.5V19.5M20.5 12.5L23 19.5M23 12.5L20.5 19.5" stroke="#ffffff" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }

  if (os === 'alibaba') {
    return (
      <svg viewBox="0 0 32 32" className="h-full w-full" fill="none">
        <rect width="32" height="32" rx="9" fill="#ea580c" />
        <path d="M11 11.5H8.5C7.4 11.5 6.5 12.4 6.5 13.5V18.5C6.5 19.6 7.4 20.5 8.5 20.5H11M21 11.5H23.5C24.6 11.5 25.5 12.4 25.5 13.5V18.5C25.5 19.6 24.6 20.5 23.5 20.5H21M12.5 16H19.5" stroke="#ffffff" strokeWidth="2.4" strokeLinecap="round" />
      </svg>
    );
  }

  if (os === 'amazon') {
    return (
      <svg viewBox="0 0 32 32" className="h-full w-full" fill="none">
        <rect width="32" height="32" rx="9" fill="#232f3e" />
        <path d="M8.5 20C12.5 23 19.5 23 23.5 19.5" stroke="#ff9900" strokeWidth="2.2" strokeLinecap="round" />
        <path d="M21.5 19L24 19.3L23.2 21.8" stroke="#ff9900" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        <text x="16" y="16" textAnchor="middle" fill="#ffffff" fontSize="8.5" fontWeight="700" fontFamily="sans-serif">AWS</text>
      </svg>
    );
  }

  if (os === 'azure') {
    return (
      <svg viewBox="0 0 32 32" className="h-full w-full" fill="none">
        <rect width="32" height="32" rx="9" fill="#0284c7" />
        <path d="M13.5 8L7.5 23H12.5L15 16.5L19 23H24.5L17.5 8H13.5Z" fill="#ffffff" />
      </svg>
    );
  }

  if (os === 'elementary') {
    return (
      <svg viewBox="0 0 32 32" className="h-full w-full" fill="none">
        <rect width="32" height="32" rx="9" fill="#0369a1" />
        <circle cx="16" cy="16" r="8" stroke="#e0f2fe" strokeWidth="2" />
        <path d="M12.5 17C14 14.5 19 11.5 20 13.5C21 15.5 15 18.5 13 18.5C15 20.5 18.5 20 20.5 18" stroke="#ffffff" strokeWidth="1.8" strokeLinecap="round" />
      </svg>
    );
  }

  if (os === 'fnos') {
    return (
      <svg viewBox="0 0 32 32" className="h-full w-full" fill="none">
        <rect width="32" height="32" rx="9" fill="#2563eb" />
        <path d="M8.5 11C9 15 12 17 16 17C20 17 23 15 23.5 11" stroke="#ffffff" strokeWidth="2.4" strokeLinecap="round" />
        <path d="M11.5 17L16 23L20.5 17" stroke="#bfdbfe" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }

  if (os === 'kylin') {
    return (
      <svg viewBox="0 0 32 32" className="h-full w-full" fill="none">
        <rect width="32" height="32" rx="9" fill="#dc2626" />
        <path d="M10 22C10.5 16 14 10.5 21.5 9.5C19 13 19.5 16 22 19C18 18.5 15 20 10 22Z" fill="#fef2f2" />
        <circle cx="16" cy="13.5" r="1.4" fill="#dc2626" />
      </svg>
    );
  }

  if (os === 'tencent') {
    return (
      <svg viewBox="0 0 32 32" className="h-full w-full" fill="none">
        <rect width="32" height="32" rx="9" fill="#0052d9" />
        <path d="M8.5 11.5H23.5L21.5 15H17.2L15 22.5H11.5L13.7 15H10.5L8.5 11.5Z" fill="#ffffff" />
      </svg>
    );
  }

  if (os === 'serial') {
    return (
      <svg viewBox="0 0 32 32" className="h-full w-full" fill="none">
        <rect width="32" height="32" rx="9" fill="#0e7490" />
        <rect x="7" y="10.5" width="18" height="11" rx="3" stroke="#ecfeff" strokeWidth="2" />
        <circle cx="11.5" cy="14.5" r="1.1" fill="#ecfeff" />
        <circle cx="16" cy="14.5" r="1.1" fill="#ecfeff" />
        <circle cx="20.5" cy="14.5" r="1.1" fill="#ecfeff" />
        <circle cx="13.7" cy="18" r="1.1" fill="#67e8f9" />
        <circle cx="18.3" cy="18" r="1.1" fill="#67e8f9" />
      </svg>
    );
  }

  if (os === 'router') {
    return (
      <svg viewBox="0 0 32 32" className="h-full w-full" fill="none">
        <rect width="32" height="32" rx="9" fill="#334155" />
        <rect x="6.5" y="15" width="19" height="8" rx="2" stroke="#38bdf8" strokeWidth="2" />
        <path d="M11 15V9.5M21 15V9.5" stroke="#94a3b8" strokeWidth="2" strokeLinecap="round" />
        <circle cx="11" cy="19" r="1.2" fill="#34d399" />
        <circle cx="15.5" cy="19" r="1.2" fill="#34d399" />
        <circle cx="20.5" cy="19" r="1.2" fill="#38bdf8" />
      </svg>
    );
  }

  if (os === 'nixos' || os === 'gentoo') {
    return (
      <svg viewBox="0 0 32 32" className="h-full w-full" fill="none">
        <rect width="32" height="32" rx="9" fill="#312e81" />
        <polygon points="16,7 24,11.5 24,20.5 16,25 8,20.5 8,11.5" stroke="#818cf8" strokeWidth="2.2" fill="none" />
        <circle cx="16" cy="16" r="3" fill="#a5b4fc" />
      </svg>
    );
  }

  // Generic sleek Linux server badge
  return (
    <svg viewBox="0 0 32 32" className="h-full w-full" fill="none">
      <rect width="32" height="32" rx="9" fill="#0f172a" stroke="#1e293b" />
      <path d="M9.5 12L14 16L9.5 20" stroke="#38bdf8" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M16.5 20H22.5" stroke="#38bdf8" strokeWidth="2.4" strokeLinecap="round" />
    </svg>
  );
}

/**
 * Large OS brand icon with optional mini country flag pinned at top-left corner.
 * Shared across PC Desktop, Web, Android Phone, and Android Tablet.
 */
export function HostBadgeIcon({
  host,
  size = 'md',
}: {
  host: Pick<HostConfig, 'name' | 'osType' | 'countryCode' | 'tags' | 'protocol'>;
  size?: 'sm' | 'md' | 'lg';
}) {
  const country = inferCountryCode(host);
  const dim =
    size === 'sm' ? 'h-8 w-8' : size === 'lg' ? 'h-12 w-12' : 'h-10 w-10';
  const resolvedOs =
    host.osType || (host.protocol === 'serial' ? 'serial' : undefined);

  return (
    <div className={`relative shrink-0 ${dim}`}>
      <OsBrandSvg osType={resolvedOs} />
      {country && <MiniCountryFlag code={country} />}
    </div>
  );
}
