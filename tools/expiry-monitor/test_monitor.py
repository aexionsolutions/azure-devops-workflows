import datetime as dt
import json
import os
from pathlib import Path
import shlex
import tempfile
import unittest
from unittest.mock import patch
import monitor
import jmespath


class MonitorTests(unittest.TestCase):
    def test_warning_boundaries(self):
        now = dt.datetime(2026, 1, 1, tzinfo=dt.timezone.utc)
        for days, expected in [(-1, "expired"), (0, "urgent"), (7, "urgent"),
                               (8, "14-days"), (14, "14-days"), (15, "30-days"),
                               (30, "30-days"), (31, "60-days"), (60, "60-days"), (61, "healthy")]:
            self.assertEqual(monitor.classify((now + dt.timedelta(days=days)).isoformat(), now), (expected, days))
        self.assertEqual(monitor.classify(None, now), ("unknown", None))

    @patch("monitor.collect")
    def test_github_advisories_keep_the_alert_open_and_actionable_errors_fail(self, collect):
        cases = [
            (["healthy", "no-expiry"], True, 0, False),
            (["60-days", "30-days", "14-days"], True, 0, True),
            (["30-days", "urgent"], True, 1, True),
            (["expired"], True, 1, True),
            (["unknown"], True, 1, True),
            (["60-days", "unavailable"], True, 1, True),
            (["60-days"], False, 1, None),
        ]
        for statuses, warn_on_upcoming, exit_code, needs_attention in cases:
            with self.subTest(statuses=statuses), tempfile.TemporaryDirectory() as folder:
                config = Path(folder) / "config.json"
                config.write_text(json.dumps({"hosts": ["example.com"]}))
                output = Path(folder) / "github-output"
                collect.return_value = {"checkedAt": "now", "items": [
                    {"kind": "tls", "name": "example.com", "status": status, "days": None}
                    for status in statuses
                ]}
                argv = ["monitor", "--config", str(config), "--output", str(Path(folder) / "report")]
                if warn_on_upcoming:
                    argv.append("--warn-on-upcoming")
                with patch("sys.argv", argv), patch.dict(os.environ, {"GITHUB_OUTPUT": str(output), "GITHUB_STEP_SUMMARY": ""}), patch("builtins.print"):
                    self.assertEqual(monitor.main(), exit_code)
                if needs_attention is None:
                    self.assertFalse(output.exists())
                else:
                    self.assertEqual(output.read_text(encoding="utf-8"), f"needs_attention={str(needs_attention).lower()}\n")

    @patch("monitor.az")
    @patch("monitor.tls_expiry")
    def test_scheduled_scans_use_the_same_expiry_policy(self, tls, az):
        # Use both workflow commands so dropping the advisory flag in either job fails this test.
        workflows = Path(__file__).resolve().parents[2] / ".github/workflows"
        scans = [
            ("expiry-monitor.yml", "public TLS", {"hosts": ["example.com"]}),
            ("azure-expiry-monitor.yml", "Azure", {"applications": ["app"]}),
        ]
        for filename, label, targets in scans:
            workflow = (workflows / filename).read_text(encoding="utf-8")
            scan = next(step for step in workflow.split("\n      - ")
                        if "run: python3 tools/expiry-monitor/monitor.py " in step)
            self.assertIn("id: scan", [line.strip() for line in scan.splitlines()], filename)
            command = next(line.strip() for line in scan.splitlines() if line.strip().startswith("run: "))
            self.assertIn("NEEDS_ATTENTION: ${{ steps.scan.outputs.needs_attention }}", workflow)
            for days, result in [(61, 0), (60, 0), (30, 0), (14, 0), (7, 1), (-1, 1)]:
                with self.subTest(scan=label, days=days), tempfile.TemporaryDirectory() as folder:
                    expiry = dt.datetime.now(dt.timezone.utc) + dt.timedelta(days=days, hours=12)
                    tls.return_value = expiry.isoformat()
                    az.return_value = {"name": "app", "passwords": [{"id": "key", "end": expiry.isoformat()}]}
                    config = Path(folder) / "config.json"
                    config.write_text(json.dumps(targets))
                    argv = shlex.split(command)[2:]
                    argv[argv.index("--config") + 1] = str(config)
                    argv.extend(["--output", str(Path(folder) / "report")])
                    output = Path(folder) / "github-output"
                    env = {"GITHUB_OUTPUT": str(output), "GITHUB_STEP_SUMMARY": ""}
                    with patch("sys.argv", argv), patch.dict(os.environ, env), patch("builtins.print") as log:
                        self.assertEqual(monitor.main(), result)
                    self.assertTrue(output.is_file(), "Scan did not emit its alert status")
                    expected = "false" if days > 60 else "true"
                    self.assertEqual(output.read_text(encoding="utf-8"), f"needs_attention={expected}\n")
                    warning = f"::warning title=Upcoming {label} expiry::"
                    self.assertEqual(any(call.args[0].startswith(warning) for call in log.call_args_list),
                                     7 < days <= 60)

    @patch("monitor.tls_expiry", side_effect=OSError("sensitive provider response"))
    def test_unreachable_is_not_healthy_or_leaked(self, _):
        result = monitor.collect({"hosts": ["example.com"]})
        self.assertEqual(result["items"][0]["status"], "unavailable")
        self.assertNotIn("sensitive", monitor.markdown(result))

    @patch("monitor.az")
    def test_credentials_empty_and_missing_expiry(self, az):
        az.side_effect = [{"name": "oidc", "passwords": [], "certificates": []},
                          {"name": "legacy", "passwords": [{"id": "key", "end": None}]}]
        result = monitor.collect({"applications": ["one", "two"]}, azure=True)
        self.assertEqual([r["status"] for r in result["items"]], ["no-expiring-credentials", "unknown"])

    @patch("monitor.az", side_effect=RuntimeError("forbidden"))
    def test_permission_failure_is_reported(self, _):
        result = monitor.collect({"subscriptions": ["subscription"]}, azure=True)
        self.assertEqual(result["items"][0]["status"], "unavailable")

    @patch("monitor.az")
    def test_certificate_failure_does_not_skip_vaults_and_only_lists_metadata(self, az):
        az.side_effect = [["certificate-id"], RuntimeError("denied"), ["vault"],
                          [{"id": "secret-id", "end": None}], [], []]
        result = monitor.collect({"subscriptions": ["subscription"]}, azure=True)
        self.assertEqual([(r["kind"], r["status"]) for r in result["items"]],
                         [("appservice-certificate", "unavailable"), ("keyvault-secret", "no-expiry")])
        calls = [call.args for call in az.call_args_list]
        self.assertIn(("resource", "list", "--subscription", "subscription", "--resource-type",
                       "Microsoft.Web/certificates", "--query", "[].id"), calls)
        vault_calls = [call for call in calls if call[0] == "keyvault" and call[1] in {"secret", "key", "certificate"}]
        self.assertEqual(len(vault_calls), 3)
        self.assertTrue(all(call[2] == "list" for call in vault_calls))

    @patch("monitor.subprocess.run")
    def test_azure_errors_do_not_include_provider_output(self, run):
        run.return_value.returncode = 1
        run.return_value.stderr = "sensitive response"
        with self.assertRaisesRegex(RuntimeError, "metadata query failed") as caught:
            monitor.az("ad", "app", "show")
        self.assertNotIn("sensitive", str(caught.exception))


    @patch("monitor.az")
    def test_no_expiry_is_informational_only_for_vault_keys_and_secrets(self, az):
        az.side_effect = [[], ["vault"], [{"id": "secret", "end": None}],
                          [{"id": "key", "end": None}], [{"id": "certificate", "end": None}]]
        rows = monitor.collect({"subscriptions": ["subscription"]}, azure=True)["items"]
        self.assertEqual([r["status"] for r in rows], ["no-expiry", "no-expiry", "unknown"])
        self.assertTrue(all(r["status"] in monitor.NON_FAILING for r in rows[:2]))
        self.assertNotIn(rows[2]["status"], monitor.NON_FAILING)


    @patch("monitor.subprocess.run")
    def test_real_key_list_shape_writes_json_markdown_and_summary(self, run):
        # Raw Azure CLI shapes, before --query projection. Keys have kid, not id.
        raw = {"key": [{"kid": "https://example.vault.azure.net/keys/route-key/version",
                        "attributes": {"enabled": True, "expires": None}}],
               "secret": [{"id": "https://example.vault.azure.net/secrets/setting",
                           "attributes": {"enabled": True, "expires": None}}],
               "certificate": [{"id": "https://example.vault.azure.net/certificates/site",
                                "attributes": {"enabled": True, "expires": "2099-01-01T00:00:00Z"}}]}

        def cli(command, **kwargs):
            offset = command.index("--query")
            args = command[:offset]
            query = command[offset + 1]
            if "resource" in args:
                data = []
            elif "--vault-name" not in args:
                data = [{"name": "example"}]
            else:
                kind = args[args.index("keyvault") + 1]
                data = raw[kind]
            from types import SimpleNamespace
            return SimpleNamespace(returncode=0, stdout=json.dumps(jmespath.search(query, data)))

        run.side_effect = cli
        with tempfile.TemporaryDirectory() as folder:
            config = Path(folder) / "config.json"
            config.write_text(json.dumps({"subscriptions": ["subscription"]}))
            output = str(Path(folder) / "report")
            summary = str(Path(folder) / "summary.md")
            with patch("sys.argv", ["monitor", "--config", str(config), "--azure", "--output", output]), patch.dict(os.environ, {"GITHUB_STEP_SUMMARY": summary}):
                self.assertEqual(monitor.main(), 0)
            report = json.loads(Path(output + ".json").read_text())
            key = next(item for item in report["items"] if item["kind"] == "keyvault-key")
            self.assertEqual(key["name"], raw["key"][0]["kid"])
            self.assertEqual(key["status"], "no-expiry")
            self.assertIn(key["name"], Path(output + ".md").read_text(encoding="utf-8"))
            self.assertEqual(Path(summary).read_text(encoding="utf-8"), Path(output + ".md").read_text(encoding="utf-8"))

    def test_missing_names_do_not_crash_or_change_finding_status(self):
        for value in [None, "", 123]:
            row = {"kind": "keyvault-key", "name": value, "status": "expired", "days": -2}
            rendered = monitor.markdown({"checkedAt": "now", "items": [row]})
            self.assertIn(str(value) if value else "(unnamed)", rendered)
            self.assertIn("expired", rendered)
        self.assertIn("(unnamed)", monitor.markdown({"checkedAt": "now", "items": [{"kind": "tls", "status": "unknown", "days": None}]}))


if __name__ == "__main__":
    unittest.main()
