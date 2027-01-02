# Shared Azure Communication Services: one verified sending domain for staging and prod.
# Secrets land in kv-wcp-shared; environments data-source them into app settings.

locals {
  shared_acs_name       = "acs-wcp-shared"
  shared_acs_email_name = "email-wcp-shared"
}

resource "azurerm_communication_service" "shared" {
  name                = local.shared_acs_name
  resource_group_name = azurerm_resource_group.shared.name
  data_location       = "United States"
  tags                = local.shared_tags
}

resource "azurerm_email_communication_service" "shared" {
  name                = local.shared_acs_email_name
  resource_group_name = azurerm_resource_group.shared.name
  data_location       = "United States"
  tags                = local.shared_tags
}

resource "azurerm_email_communication_service_domain" "shared" {
  name              = var.email_sending_domain
  email_service_id  = azurerm_email_communication_service.shared.id
  domain_management = "CustomerManaged"
  tags              = local.shared_tags
}

# Azure refuses to link a domain until its DNS records are verified.
resource "azurerm_communication_service_email_domain_association" "shared" {
  count                    = var.email_domain_verified ? 1 : 0
  communication_service_id = azurerm_communication_service.shared.id
  email_service_domain_id  = azurerm_email_communication_service_domain.shared.id
}

# Terraform-owned: refreshed on bootstrap apply.
resource "azurerm_key_vault_secret" "acs_connection_string" {
  name         = "ACS-CONNECTION-STRING"
  value        = azurerm_communication_service.shared.primary_connection_string
  key_vault_id = azurerm_key_vault.shared.id
  depends_on   = [azurerm_role_assignment.shared_kv_admin]
}

resource "azurerm_key_vault_secret" "acs_email_sender" {
  name         = "ACS-EMAIL-SENDER"
  value        = "DoNotReply@${var.email_sending_domain}"
  key_vault_id = azurerm_key_vault.shared.id
  depends_on   = [azurerm_role_assignment.shared_kv_admin]
}
