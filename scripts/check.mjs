import { spawnSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm"
const isWsl = process.platform === "linux" && Boolean(process.env.WSL_DISTRO_NAME || existsSync("/proc/sys/fs/binfmt_misc/WSLInterop"))

function run(label, cmd, args, options = {}) {
  console.log(`\n==> ${label}`)
  const result = spawnSync(cmd, args, {
    cwd: options.cwd ?? root,
    stdio: options.stdio ?? "inherit",
    timeout: options.timeout,
    shell: false,
  })
  if (result.error) {
    console.error(`FAIL (${label}): ${result.error.message}`)
    process.exit(1)
  }
  if (result.status !== 0) {
    console.error(`FAIL (${label}): exited with code ${result.status}`)
    process.exit(result.status ?? 1)
  }
}

function checkLockfileAndManifests() {
  console.log("\n==> manifest and lockfile consistency")
  const readJson = (rel) => JSON.parse(readFileSync(resolve(root, rel), "utf8"))
  const rootPkg = readJson("package.json")
  const lock = readJson("package-lock.json")

  if (lock.version !== rootPkg.version || lock.packages?.[""]?.version !== rootPkg.version) {
    console.error(`FAIL: package-lock.json root version (${lock.version}) != package.json (${rootPkg.version})`)
    process.exit(1)
  }

  for (const ws of rootPkg.workspaces ?? []) {
    const wsPkg = readJson(`${ws}/package.json`)
    const lockWs = lock.packages?.[ws]
    if (!lockWs) {
      console.error(`FAIL: workspace ${ws} missing from package-lock.json`)
      process.exit(1)
    }
    if (wsPkg.dependencies && Object.keys(wsPkg.dependencies).length > 0) {
      console.error(`FAIL: ${ws}/package.json must not declare runtime dependencies`)
      process.exit(1)
    }
    if (lockWs.version !== wsPkg.version) {
      console.error(`FAIL: package-lock.json ${ws} version (${lockWs.version}) != ${wsPkg.version}`)
      process.exit(1)
    }
    if (JSON.stringify(lockWs.dependencies ?? {}) !== JSON.stringify(wsPkg.dependencies ?? {})) {
      console.error(`FAIL: package-lock.json ${ws} dependencies out of sync`)
      process.exit(1)
    }
    if (JSON.stringify(lockWs.peerDependencies ?? {}) !== JSON.stringify(wsPkg.peerDependencies ?? {})) {
      console.error(`FAIL: package-lock.json ${ws} peerDependencies out of sync`)
      process.exit(1)
    }
  }
  console.log("manifests & lockfile: ok")
}

function findCommand(candidates) {
  for (const candidate of candidates) {
    if (candidate.includes("/") || candidate.includes("\\")) {
      if (existsSync(candidate)) return candidate
      continue
    }
    const probe = spawnSync(process.platform === "win32" ? "where" : "which", [candidate], {
      encoding: "utf8",
    })
    if (probe.status === 0 && probe.stdout.trim()) {
      return probe.stdout.trim().split(/\r?\n/)[0]
    }
  }
  return null
}

function toWindowsPath(posixPath) {
  const res = spawnSync("wslpath", ["-w", posixPath], { encoding: "utf8" })
  if (res.status !== 0) {
    throw new Error(`wslpath failed for ${posixPath}: ${res.stderr}`)
  }
  return res.stdout.trim()
}

// 1. Lockfile & manifest sanity (catches npm ci drift before push)
checkLockfileAndManifests()

// 2. POSIX sh syntax checks (Linux / macOS)
if (process.platform !== "win32") {
  const shellScripts = [
    "install.sh",
    "install-v2.sh",
    "uninstall.sh",
    "tests/installer.test.sh",
    "tests/installer-legacy.test.sh",
    "tests/smoke.sh",
  ]
  for (const script of shellScripts) {
    run(`sh -n ${script}`, "sh", ["-n", script])
  }
}

// 3. Unit tests & TypeScript strict check
run("npm test", npmCmd, ["test"])
run("npm run typecheck", npmCmd, ["run", "typecheck"])

// 4. Unix installer tests
if (process.platform !== "win32") {
  run("npm run test:installer", npmCmd, ["run", "test:installer"])
}

// 5. PowerShell installer tests (Windows native or WSL2 interop)
const psTestPosix = resolve(root, "tests/installer.test.ps1")
const psOpts = { stdio: ["ignore", "inherit", "inherit"], timeout: 60000 }
if (process.platform === "win32") {
  const ps5 = findCommand(["powershell.exe", "powershell"])
  const ps7 = findCommand(["pwsh.exe", "pwsh"])
  if (ps5) {
    run("Installer test (Windows PowerShell 5.1)", ps5, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", psTestPosix], psOpts)
  }
  if (ps7) {
    run("Installer test (PowerShell 7)", ps7, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", psTestPosix], psOpts)
  }
} else if (isWsl) {
  const ps5 = findCommand([
    "powershell.exe",
    "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe",
  ])
  const ps7 = findCommand([
    "pwsh.exe",
    "/mnt/c/Program Files/PowerShell/7/pwsh.exe",
  ])
  if (ps5 || ps7) {
    const winTestPath = toWindowsPath(psTestPosix)
    const winCwd = existsSync("/mnt/c") ? "/mnt/c" : root
    if (ps5) {
      run("Installer test (Windows PowerShell 5.1 via WSL)", ps5, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", winTestPath], { ...psOpts, cwd: winCwd })
    }
    if (ps7) {
      run("Installer test (PowerShell 7 via WSL)", ps7, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", winTestPath], { ...psOpts, cwd: winCwd })
    }
  } else {
    console.log("\n==> skipping PowerShell installer tests (no Windows PowerShell found on WSL)")
  }
}

console.log("\nAll local checks passed.")
