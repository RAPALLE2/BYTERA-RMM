"""
catalog.py (module "toolbox") - built-in collection of useful admin websites.

Only official / well-known sources. Each entry: id (stable, used to hide it),
category, name, url, description (English, translated in the frontend), icon.
"""

CATEGORIES = [
    ("iso", "💿", "ISO & OS downloads"),
    ("boot", "🔌", "Boot media & rescue"),
    ("deploy", "📦", "Software & deployment"),
    ("diag", "🩺", "Diagnostics & hardware"),
    ("drivers", "🧩", "Drivers & vendor support"),
    ("net", "🌐", "Network & DNS"),
    ("sec", "🛡️", "Security"),
    ("ref", "📚", "Reference & helpers"),
]

BUILTIN = [
    # ISO & OS downloads ("ISO grabber")
    ("win11-iso", "iso", "Windows 11 ISO", "https://www.microsoft.com/software-download/windows11", "Official Windows 11 ISO and installation media from Microsoft."),
    ("win10-iso", "iso", "Windows 10 ISO", "https://www.microsoft.com/software-download/windows10", "Official Windows 10 installation media from Microsoft."),
    ("evalcenter", "iso", "Microsoft Evaluation Center", "https://www.microsoft.com/evalcenter", "Trial ISOs of Windows Server, Enterprise editions and more."),
    ("uupdump", "iso", "UUP dump", "https://uupdump.net/", "Builds Windows ISOs of any build directly from Microsoft's update servers."),
    ("fido", "iso", "Fido (ISO download script)", "https://github.com/pbatard/Fido", "PowerShell script by the Rufus author that downloads official Windows ISOs."),
    ("ubuntu", "iso", "Ubuntu", "https://ubuntu.com/download", "Ubuntu Desktop and Server downloads."),
    ("debian", "iso", "Debian", "https://www.debian.org/distrib/", "Debian installation images."),
    ("fedora", "iso", "Fedora", "https://fedoraproject.org/", "Fedora Workstation, Server and spins."),
    ("proxmox", "iso", "Proxmox downloads", "https://www.proxmox.com/en/downloads", "ISOs of Proxmox VE, Backup Server and Mail Gateway."),
    ("truenas", "iso", "TrueNAS", "https://www.truenas.com/download/", "TrueNAS storage OS images."),
    ("distrowatch", "iso", "DistroWatch", "https://distrowatch.com/", "Overview of Linux and BSD distributions with download links."),
    # Boot media & rescue
    ("rufus", "boot", "Rufus", "https://rufus.ie/", "Creates bootable USB drives from ISOs."),
    ("ventoy", "boot", "Ventoy", "https://www.ventoy.net/", "One USB drive for many ISOs - just copy the ISO files onto it."),
    ("iventoy", "boot", "iVentoy", "https://www.iventoy.com/", "PXE network boot server for ISO files."),
    ("etcher", "boot", "balenaEtcher", "https://etcher.balena.io/", "Writes images to USB drives and SD cards."),
    ("hirens", "boot", "Hiren's BootCD PE", "https://www.hirensbootcd.org/", "Windows PE rescue system with many repair tools."),
    ("sysrescue", "boot", "SystemRescue", "https://www.system-rescue.org/", "Linux rescue system for repairing systems and data."),
    ("clonezilla", "boot", "Clonezilla", "https://clonezilla.org/", "Disk and partition imaging and cloning."),
    ("gparted", "boot", "GParted Live", "https://gparted.org/livecd.php", "Bootable partition editor."),
    ("memtest", "boot", "Memtest86+", "https://www.memtest.org/", "Bootable memory (RAM) test."),
    # Software & deployment
    ("ninite", "deploy", "Ninite", "https://ninite.com/", "Installs and updates many common programs in one go."),
    ("winget", "deploy", "winget.run", "https://winget.run/", "Search the winget package catalog."),
    ("choco", "deploy", "Chocolatey packages", "https://community.chocolatey.org/packages", "Chocolatey community package repository."),
    ("msupdatecatalog", "deploy", "Microsoft Update Catalog", "https://www.catalog.update.microsoft.com/", "Download single Windows updates and drivers by KB number."),
    # Diagnostics & hardware
    ("sysinternals", "diag", "Sysinternals", "https://learn.microsoft.com/sysinternals/", "Process Explorer, Autoruns, ProcMon and other Microsoft tools."),
    ("crystaldisk", "diag", "CrystalDiskInfo", "https://crystalmark.info/en/software/crystaldiskinfo/", "Reads the SMART health status of drives."),
    ("hwinfo", "diag", "HWiNFO", "https://www.hwinfo.com/", "Detailed hardware information and sensors."),
    ("nirsoft", "diag", "NirSoft", "https://www.nirsoft.net/", "Small Windows utilities (BlueScreenView, WirelessKeyView, ...)."),
    # Drivers & vendor support
    ("dell", "drivers", "Dell Support", "https://www.dell.com/support/home", "Drivers, BIOS and warranty by service tag."),
    ("hp", "drivers", "HP Support", "https://support.hp.com/drivers", "Drivers and software for HP devices."),
    ("lenovo", "drivers", "Lenovo Support", "https://pcsupport.lenovo.com/", "Drivers, BIOS and warranty for Lenovo devices."),
    ("intel", "drivers", "Intel Driver & Support Assistant", "https://www.intel.com/content/www/us/en/support/detect.html", "Detects and updates Intel drivers."),
    ("amd", "drivers", "AMD Drivers", "https://www.amd.com/en/support", "Drivers for AMD graphics cards and chipsets."),
    ("nvidia", "drivers", "NVIDIA Drivers", "https://www.nvidia.com/drivers", "Drivers for NVIDIA graphics cards."),
    # Network & DNS
    ("mxtoolbox", "net", "MxToolbox", "https://mxtoolbox.com/", "MX, SPF, DKIM, blacklist and DNS checks."),
    ("dnschecker", "net", "DNS Checker", "https://dnschecker.org/", "DNS propagation check from many locations."),
    ("ssllabs", "net", "SSL Labs Server Test", "https://www.ssllabs.com/ssltest/", "Checks the TLS configuration of a web server."),
    ("crtsh", "net", "crt.sh", "https://crt.sh/", "Search issued TLS certificates (certificate transparency)."),
    ("ipcalc", "net", "IP Calculator", "https://jodies.de/ipcalc", "Subnet and netmask calculator."),
    ("ipinfo", "net", "ipinfo.io", "https://ipinfo.io/", "Information about an IP address (location, provider)."),
    ("speedtest", "net", "Speedtest", "https://www.speedtest.net/", "Internet connection speed test."),
    # Security
    ("virustotal", "sec", "VirusTotal", "https://www.virustotal.com/", "Scan files and URLs with many virus scanners."),
    ("hibp", "sec", "Have I Been Pwned", "https://haveibeenpwned.com/", "Checks whether an e-mail address appeared in a data breach."),
    ("cve", "sec", "CVE", "https://www.cve.org/", "Database of publicly known vulnerabilities."),
    ("nvd", "sec", "NVD", "https://nvd.nist.gov/", "US National Vulnerability Database with severity scores."),
    # Reference & helpers
    ("releasehealth", "ref", "Windows release health", "https://learn.microsoft.com/windows/release-health/", "Known issues and versions of Windows."),
    ("endoflife", "ref", "endoflife.date", "https://endoflife.date/", "End-of-life dates of operating systems and software."),
    ("ss64", "ref", "SS64", "https://ss64.com/", "Command reference for CMD, PowerShell, Bash and more."),
    ("explainshell", "ref", "explainshell", "https://explainshell.com/", "Explains the parts of a shell command."),
    ("crontab", "ref", "crontab.guru", "https://crontab.guru/", "Builds and explains cron schedules."),
    ("regex101", "ref", "regex101", "https://regex101.com/", "Test and explain regular expressions."),
    ("cyberchef", "ref", "CyberChef", "https://gchq.github.io/CyberChef/", "Encode, decode, convert and analyse data."),
]


def builtin_entries() -> list[dict]:
    icons = {cid: ic for cid, ic, _ in CATEGORIES}
    return [{"id": "b:" + bid, "category": cat, "name": name, "url": url, "description": desc,
             "icon": icons.get(cat, "🔗"), "source": "builtin"}
            for bid, cat, name, url, desc in BUILTIN]
