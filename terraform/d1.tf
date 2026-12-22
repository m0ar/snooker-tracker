resource "cloudflare_d1_database" "snooker" {
  account_id = var.cloudflare_account_id
  name       = "snooker"

  # Holds the accounts and results, which a replaced database would lose
  lifecycle {
    prevent_destroy = true
  }
}
