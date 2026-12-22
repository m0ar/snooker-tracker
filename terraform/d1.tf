resource "cloudflare_d1_database" "snooker_history" {
  account_id = var.cloudflare_account_id
  name       = "snooker-history"
}
