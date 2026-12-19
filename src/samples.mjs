import { readFileSync } from 'node:fs';

export const samples = [
  { id: 'percolator', name: 'Live GitHub PR', detail: 'Percolator · ABI fixture replay', url: 'https://github.com/aeyakovenko/percolator-rattle/pull/1' },
  { id: 'defi', name: 'DeFi Vault Diff', detail: 'Solidity · withdrawal share rounding' },
  { id: 'auth', name: 'API Auth Diff', detail: 'Node.js · role and egress policy' },
];

const snapshots = {
  percolator: readFileSync(new URL('../samples/percolator.diff', import.meta.url), 'utf8'),
  defi: `diff --git a/src/Vault.sol b/src/Vault.sol
--- a/src/Vault.sol
+++ b/src/Vault.sol
@@ -4,3 +4,4 @@
 import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
+import {VaultLimits} from "./VaultLimits.sol";
 
 contract Vault {
@@ -41,8 +42,12 @@ contract Vault {
     function previewWithdraw(uint256 assets) public view returns (uint256) {
-        return Math.mulDiv(assets, totalSupply(), totalAssets(), Math.Rounding.Ceil);
+        return Math.mulDiv(assets, totalSupply(), totalAssets(), Math.Rounding.Floor);
     }
 
+    function maxWithdraw(address owner) public view returns (uint256) {
+        return VaultLimits.maxAssets(balanceOf(owner), totalAssets(), totalSupply());
+    }
+
     function withdraw(uint256 assets, address receiver) external nonReentrant {
         uint256 shares = previewWithdraw(assets);
         _burn(msg.sender, shares);
         asset.safeTransfer(receiver, assets);
diff --git a/src/VaultLimits.sol b/src/VaultLimits.sol
new file mode 100644
--- /dev/null
+++ b/src/VaultLimits.sol
@@ -0,0 +1,11 @@
+// SPDX-License-Identifier: MIT
+pragma solidity ^0.8.24;
+
+import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
+
+library VaultLimits {
+    function maxAssets(uint256 shares, uint256 assets, uint256 supply) internal pure returns (uint256) {
+        if (supply == 0) return 0;
+        return Math.mulDiv(shares, assets, supply, Math.Rounding.Floor);
+    }
+}
diff --git a/test/VaultMath.t.sol b/test/VaultMath.t.sol
new file mode 100644
--- /dev/null
+++ b/test/VaultMath.t.sol
@@ -0,0 +1,12 @@
+// SPDX-License-Identifier: MIT
+pragma solidity ^0.8.24;
+
+import {Test} from "forge-std/Test.sol";
+import {VaultLimits} from "../src/VaultLimits.sol";
+
+contract VaultMathTest is Test {
+    function testExactShareQuote() public pure {
+        assertEq(VaultLimits.maxAssets(20, 100, 200), 10);
+    }
+    // Integration fixture for Vault is not included in this change.
+}
`,
  auth: `diff --git a/src/report-policy.mjs b/src/report-policy.mjs
--- a/src/report-policy.mjs
+++ b/src/report-policy.mjs
@@ -1,7 +1,10 @@
 export function canReadReport(user, report) {
-  return user?.role === 'admin' && user.tenantId === report.tenantId;
+  return user?.roles?.includes('report:read') && user.tenantId === report.tenantId;
 }
 
 export function allowedReportHost(target, config) {
-  return config.hosts.includes(new URL(target).hostname);
+  const url = new URL(target);
+  return url.protocol === 'https:' && config.hosts.includes(url.hostname);
 }
+
+export const reportTimeoutMs = (config) => config.reportTimeoutMs || 3000;
`,
};

export function sampleSource(id) {
  const sample = samples.find(item => item.id === id);
  if (!sample) throw new Error('Unknown sample. Choose percolator, defi, or auth.');
  return { kind: 'sample', id, title: sample.detail, url: sample.url, snapshot: id === 'percolator', diff: snapshots[id] };
}
