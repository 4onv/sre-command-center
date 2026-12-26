// AegisOps on Azure — Bicep alternative to infra/terraform/azure/.
// Same core footprint (ACR, Log Analytics, Key Vault, AKS with monitoring)
// for teams that prefer Azure-native IaC. APIM and role assignments beyond
// AcrPull are intentionally left to the Terraform version.
//
// Deploy:
//   az group create --name rg-aegisops-dev --location centralindia
//   az deployment group create \
//     --resource-group rg-aegisops-dev \
//     --template-file main.bicep \
//     --parameters @main.parameters.json
//
// Preview first with: az deployment group what-if ...

@description('Azure region for all resources.')
param location string = resourceGroup().location

@description('Deployment environment; drives naming and tags.')
@allowed(['dev', 'staging', 'prod'])
param environment string = 'dev'

@description('Short lowercase-alphanumeric prefix for resource names.')
@minLength(3)
@maxLength(12)
param namePrefix string = 'aegisops'

@description('AKS Kubernetes version (minor).')
param kubernetesVersion string = '1.30'

@description('VM size for AKS nodes.')
param nodeVmSize string = 'Standard_D4s_v5'

@description('Nodes in the system pool.')
@minValue(1)
@maxValue(10)
param systemNodeCount int = 2

@description('Minimum nodes in the autoscaling user pool.')
param userNodeMinCount int = 2

@description('Maximum nodes in the autoscaling user pool.')
param userNodeMaxCount int = 6

@description('Log Analytics retention in days.')
@minValue(30)
@maxValue(730)
param logRetentionDays int = 30

var tags = {
  project: 'aegisops'
  environment: environment
  owner: 'platform'
  managed_by: 'bicep'
  repository: 'sre-command-center'
}

var aksName = 'aks-${namePrefix}-${environment}'
var acrName = 'acr${namePrefix}${environment}' // alphanumeric only
var kvName = 'kv-${namePrefix}-${environment}'
var lawName = 'law-${namePrefix}-${environment}'

// --- Observability -----------------------------------------------------------
resource logAnalytics 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: lawName
  location: location
  tags: tags
  properties: {
    sku: {
      name: 'PerGB2018'
    }
    retentionInDays: logRetentionDays
  }
}

// --- Container registry ------------------------------------------------------
resource acr 'Microsoft.ContainerRegistry/registries@2023-11-01-preview' = {
  name: acrName
  location: location
  tags: tags
  sku: {
    name: 'Standard' // Premium required for private endpoints / geo-replication
  }
  properties: {
    adminUserEnabled: false // pulls authenticate via managed identity (AcrPull)
  }
}

// --- Key Vault ---------------------------------------------------------------
resource keyVault 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: kvName
  location: location
  tags: tags
  properties: {
    tenantId: subscription().tenantId
    sku: {
      family: 'A'
      name: 'standard'
    }
    enableRbacAuthorization: true // Azure RBAC, not legacy access policies
    enableSoftDelete: true
    softDeleteRetentionInDays: 7
    enablePurgeProtection: environment == 'prod' ? true : null
  }
}

// --- AKS ---------------------------------------------------------------------
resource aks 'Microsoft.ContainerService/managedClusters@2024-05-01' = {
  name: aksName
  location: location
  tags: tags
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    kubernetesVersion: kubernetesVersion
    dnsPrefix: aksName
    enableRBAC: true
    disableLocalAccounts: true // Entra ID + Azure RBAC only
    aadProfile: {
      managed: true
      enableAzureRBAC: true
    }
    // Workload identity + OIDC issuer: pods exchange a projected SA token
    // for an Entra ID token — no stored cloud credentials in the cluster.
    oidcIssuerProfile: {
      enabled: true
    }
    securityProfile: {
      workloadIdentity: {
        enabled: true
      }
    }
    agentPoolProfiles: [
      {
        // System pool: platform add-ons only.
        name: 'system'
        mode: 'System'
        vmSize: nodeVmSize
        count: systemNodeCount
        availabilityZones: ['1', '2', '3']
        osType: 'Linux'
        osDiskSizeGB: 64
        nodeTaints: ['CriticalAddonsOnly=true:NoSchedule']
      }
      {
        // User pool: AegisOps workloads, cluster-autoscaled.
        name: 'user'
        mode: 'User'
        vmSize: nodeVmSize
        count: userNodeMinCount
        minCount: userNodeMinCount
        maxCount: userNodeMaxCount
        enableAutoScaling: true
        availabilityZones: ['1', '2', '3']
        osType: 'Linux'
        osDiskSizeGB: 64
        nodeLabels: {
          'workload-type': 'apps'
        }
      }
    ]
    networkProfile: {
      networkPlugin: 'azure' // Azure CNI: pods get VNet IPs
      networkPolicy: 'azure'
      loadBalancerSku: 'standard'
      serviceCidr: '10.2.0.0/16'
      dnsServiceIP: '10.2.0.10'
    }
    addonProfiles: {
      // Container Insights -> Log Analytics.
      omsagent: {
        enabled: true
        config: {
          logAnalyticsWorkspaceResourceID: logAnalytics.id
        }
      }
      // Secrets Store CSI driver: mount Key Vault secrets, auto-rotate.
      azureKeyvaultSecretsProvider: {
        enabled: true
        config: {
          enableSecretRotation: 'true'
          rotationPollInterval: '2m'
        }
      }
    }
  }
}

// AKS kubelet identity may pull from ACR — no imagePullSecrets, no passwords.
// AcrPull built-in role: 7f951dda-4ed3-4680-a7ca-43fe172d538d
resource acrPull 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(acr.id, aks.id, 'acrpull')
  scope: acr
  properties: {
    principalId: aks.properties.identityProfile.kubeletidentity.objectId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId(
      'Microsoft.Authorization/roleDefinitions',
      '7f951dda-4ed3-4680-a7ca-43fe172d538d'
    )
  }
}

// --- Outputs -----------------------------------------------------------------
output aksClusterName string = aks.name
output aksOidcIssuerUrl string = aks.properties.oidcIssuerProfile.issuerURL
output acrLoginServer string = acr.properties.loginServer
output keyVaultName string = keyVault.name
output keyVaultUri string = keyVault.properties.vaultUri
output logAnalyticsWorkspaceId string = logAnalytics.id
