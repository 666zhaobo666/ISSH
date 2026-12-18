package gateway

import (
	"math"
	"sort"
	"strconv"
	"strings"
	"time"
)

const metricsProbeCmd = `awk 'BEGIN{if((getline h<"/proc/sys/kernel/hostname")>0)close("/proc/sys/kernel/hostname");else h="unknown";os="Linux";while((getline l<"/etc/os-release")>0){if(l~/^PRETTY_NAME=/){sub(/^PRETTY_NAME=/,"",l);gsub(/"/,"",l);os=l;break}};close("/etc/os-release");if((getline up<"/proc/uptime")>0)close("/proc/uptime");else up="0 0";c0="";cores=0;while((getline l<"/proc/stat")>0){if(c0==""&&l~/^cpu /)c0=l;else if(l~/^cpu[0-9]/)cores++;else if(cores>0)break};close("/proc/stat");if(cores<1)cores=1;if((getline la<"/proc/loadavg")>0)close("/proc/loadavg");else la="0 0 0";print "===HOST===";print h;print "===OS===";print os;print "===UPTIME===";print up;print "===CPU===";print c0;print cores;print la;print "===MEM===";while((getline l<"/proc/meminfo")>0){if(l~/^(MemTotal|MemFree|MemAvailable|Buffers|Cached|SwapTotal|SwapFree):/)print l};close("/proc/meminfo");print "===NET===";while((getline l<"/proc/net/dev")>0){if(l~/:/)print l};close("/proc/net/dev");while((getline l<"/etc/passwd")>0){split(l,a,":");u[a[3]]=a[1]};close("/etc/passwd");print "===PROC==="} FNR==1{if(pid&&rss>0){st="";tk=0;if((getline st<("/proc/"pid"/stat"))>0){close("/proc/"pid"/stat");sub(/^.*\) /,"",st);split(st,sf," ");tk=sf[12]+sf[13]};print pid,usr,"T:"tk,rss,nm};pid="";usr="root";rss=0;nm=""} /^Pid:/{pid=$2} /^Uid:/{usr=($2 in u)?u[$2]:$2} /^VmRSS:/{rss=$2+0} /^Name:/{nm=$2} END{if(pid&&rss>0){st="";tk=0;if((getline st<("/proc/"pid"/stat"))>0){close("/proc/"pid"/stat");sub(/^.*\) /,"",st);split(st,sf," ");tk=sf[12]+sf[13]};print pid,usr,"T:"tk,rss,nm}}' /proc/[0-9]*/status 2>/dev/null; echo "===TZ==="; tz=$(readlink /etc/localtime 2>/dev/null); echo "${tz##*/zoneinfo/}"; echo "===DISK==="; df -P -k 2>/dev/null`

type metricsTracker struct {
	prevCPUTotal  uint64
	prevCPUIdle   uint64
	prevNet       map[string][2]uint64
	prevProcTicks map[int]uint64
	prevTime      time.Time
}

func newMetricsTracker() *metricsTracker {
	return &metricsTracker{
		prevNet:       map[string][2]uint64{},
		prevProcTicks: map[int]uint64{},
	}
}

func (mt *metricsTracker) parse(raw string) map[string]any {
	now := time.Now()
	dt := now.Sub(mt.prevTime).Seconds()
	if mt.prevTime.IsZero() || dt <= 0.05 {
		dt = 0
	}

	sections := map[string][]string{}
	cur := ""
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimRight(line, "\r")
		if strings.HasPrefix(line, "===") && strings.HasSuffix(line, "===") {
			cur = strings.Trim(line, "=")
			continue
		}
		if cur != "" {
			sections[cur] = append(sections[cur], line)
		}
	}

	hostname := ""
	if l := sections["HOST"]; len(l) > 0 {
		hostname = strings.TrimSpace(l[0])
	}
	osName := ""
	if l := sections["OS"]; len(l) > 0 {
		osName = strings.TrimSpace(l[0])
	}
	timezone := "UTC"
	if l := sections["TZ"]; len(l) > 0 {
		tz := strings.TrimSpace(l[0])
		if tz != "" && !strings.HasPrefix(tz, "/") {
			timezone = tz
		}
	}
	var uptimeSec uint64
	if l := sections["UPTIME"]; len(l) > 0 {
		fields := strings.Fields(l[0])
		if len(fields) > 0 {
			if f, err := strconv.ParseFloat(fields[0], 64); err == nil {
				uptimeSec = uint64(f)
			}
		}
	}

	// CPU
	var usagePercent float64
	var deltaTotalCPUTicks uint64
	cores := 1
	loadAvg := [3]float64{0, 0, 0}
	if cpuLines := sections["CPU"]; len(cpuLines) > 0 {
		for _, line := range cpuLines {
			if strings.HasPrefix(line, "cpu ") {
				fields := strings.Fields(line)
				var total, idle uint64
				for i := 1; i < len(fields); i++ {
					v, _ := strconv.ParseUint(fields[i], 10, 64)
					total += v
					if i == 4 || i == 5 {
						idle += v
					}
				}
				if mt.prevCPUTotal > 0 && total > mt.prevCPUTotal {
					dTotal := total - mt.prevCPUTotal
					deltaTotalCPUTicks = dTotal
					dIdle := uint64(0)
					if idle > mt.prevCPUIdle {
						dIdle = idle - mt.prevCPUIdle
					}
					if dTotal > 0 {
						usagePercent = float64(dTotal-dIdle) / float64(dTotal) * 100.0
					}
				}
				mt.prevCPUTotal = total
				mt.prevCPUIdle = idle
			}
		}
		if len(cpuLines) >= 2 {
			if n, err := strconv.Atoi(strings.TrimSpace(cpuLines[1])); err == nil && n > 0 {
				cores = n
			}
		}
		if len(cpuLines) >= 3 {
			lf := strings.Fields(cpuLines[2])
			for i := 0; i < 3 && i < len(lf); i++ {
				loadAvg[i], _ = strconv.ParseFloat(lf[i], 64)
			}
		}
	}

	// Memory
	memMap := map[string]uint64{}
	for _, line := range sections["MEM"] {
		parts := strings.SplitN(line, ":", 2)
		if len(parts) != 2 {
			continue
		}
		key := strings.TrimSpace(parts[0])
		f := strings.Fields(parts[1])
		if len(f) > 0 {
			kb, _ := strconv.ParseUint(f[0], 10, 64)
			memMap[key] = kb * 1024
		}
	}
	memTotal := memMap["MemTotal"]
	memAvail := memMap["MemAvailable"]
	if memAvail == 0 {
		memAvail = memMap["MemFree"] + memMap["Buffers"] + memMap["Cached"]
	}
	memUsed := uint64(0)
	if memTotal > memAvail {
		memUsed = memTotal - memAvail
	}
	swapTotal := memMap["SwapTotal"]
	swapFree := memMap["SwapFree"]
	swapUsed := uint64(0)
	if swapTotal > swapFree {
		swapUsed = swapTotal - swapFree
	}

	// Network
	netOut := []map[string]any{}
	for _, line := range sections["NET"] {
		if !strings.Contains(line, ":") {
			continue
		}
		parts := strings.SplitN(line, ":", 2)
		iface := strings.TrimSpace(parts[0])
		if iface == "" || iface == "lo" {
			continue
		}
		f := strings.Fields(parts[1])
		if len(f) < 9 {
			continue
		}
		rx, _ := strconv.ParseUint(f[0], 10, 64)
		tx, _ := strconv.ParseUint(f[8], 10, 64)
		var rxRate, txRate float64
		if prev, ok := mt.prevNet[iface]; ok && dt > 0 {
			if rx >= prev[0] {
				rxRate = float64(rx-prev[0]) / dt
			}
			if tx >= prev[1] {
				txRate = float64(tx-prev[1]) / dt
			}
		}
		mt.prevNet[iface] = [2]uint64{rx, tx}
		netOut = append(netOut, map[string]any{
			"interfaceName": iface,
			"rxBytesPerSec": rxRate,
			"txBytesPerSec": txRate,
		})
	}
	mt.prevTime = now

	// Disks
	disks := []map[string]any{}
	for i, line := range sections["DISK"] {
		if i == 0 {
			continue
		}
		f := strings.Fields(line)
		if len(f) < 6 {
			continue
		}
		fs := f[0]
		if !strings.HasPrefix(fs, "/") {
			continue
		}
		totalKB, _ := strconv.ParseUint(f[1], 10, 64)
		usedKB, _ := strconv.ParseUint(f[2], 10, 64)
		availKB, _ := strconv.ParseUint(f[3], 10, 64)
		totalB := totalKB * 1024
		usedB := usedKB * 1024
		availB := availKB * 1024
		pctStr := strings.TrimSuffix(f[4], "%")
		pct, _ := strconv.ParseFloat(pctStr, 64)
		disks = append(disks, map[string]any{
			"filesystem":     fs,
			"mountPoint":     f[5],
			"totalBytes":     totalB,
			"usedBytes":      usedB,
			"availableBytes": availB,
			"usePercent":     pct,
		})
	}

	// Top Processes (GNU ps %cpu or universal /proc ticks delta for Alpine/BusyBox)
	type procRow struct {
		pid      int
		user     string
		cpuP     float64
		memBytes uint64
		cmd      string
	}
	var rows []procRow
	nextProcTicks := map[int]uint64{}
	usedTickMode := false
	for _, line := range sections["PROC"] {
		f := strings.Fields(line)
		if len(f) < 5 {
			continue
		}
		pid, err := strconv.Atoi(f[0])
		if err != nil || pid <= 0 {
			continue
		}
		cmd := strings.Join(f[4:], " ")
		if strings.Contains(cmd, "ps -eo pid=") || strings.Contains(cmd, "/proc/[0-9]*/status") || cmd == "ps" || cmd == "awk" {
			continue
		}
		var cpuP float64
		if strings.HasPrefix(f[2], "T:") {
			usedTickMode = true
			ticks, _ := strconv.ParseUint(f[2][2:], 10, 64)
			nextProcTicks[pid] = ticks
			if prevTicks, ok := mt.prevProcTicks[pid]; ok && deltaTotalCPUTicks > 0 && ticks >= prevTicks {
				pct := float64(ticks-prevTicks) / float64(deltaTotalCPUTicks) * 100.0 * float64(cores)
				cpuP = math.Round(pct*10) / 10
			}
		} else {
			cpuP, _ = strconv.ParseFloat(f[2], 64)
		}
		rssKB, _ := strconv.ParseUint(f[3], 10, 64)
		rows = append(rows, procRow{
			pid:      pid,
			user:     f[1],
			cpuP:     cpuP,
			memBytes: rssKB * 1024,
			cmd:      cmd,
		})
	}
	if usedTickMode {
		mt.prevProcTicks = nextProcTicks
		sort.Slice(rows, func(i, j int) bool {
			if rows[i].cpuP != rows[j].cpuP {
				return rows[i].cpuP > rows[j].cpuP
			}
			return rows[i].memBytes > rows[j].memBytes
		})
	}
	if len(rows) > 10 {
		rows = rows[:10]
	}
	procs := make([]map[string]any, 0, len(rows))
	for _, r := range rows {
		procs = append(procs, map[string]any{
			"pid":        r.pid,
			"user":       r.user,
			"cpuPercent": r.cpuP,
			"memBytes":   r.memBytes,
			"command":    r.cmd,
		})
	}

	return map[string]any{
		"timestamp":     now.UnixMilli(),
		"hostname":      hostname,
		"osName":        osName,
		"timezone":      timezone,
		"uptimeSeconds": uptimeSec,
		"cpu": map[string]any{
			"usagePercent": usagePercent,
			"cores":        cores,
			"loadAvg":      loadAvg,
		},
		"memory": map[string]any{
			"totalBytes":     memTotal,
			"usedBytes":      memUsed,
			"freeBytes":      memAvail,
			"swapTotalBytes": swapTotal,
			"swapUsedBytes":  swapUsed,
		},
		"network":      netOut,
		"disks":        disks,
		"topProcesses": procs,
	}
}
