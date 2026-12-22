resource "cloudflare_d1_database" "snooker" {
  account_id = var.cloudflare_account_id
  name       = "snooker"
}
