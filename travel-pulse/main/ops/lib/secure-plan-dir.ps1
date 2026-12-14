param(
    [Parameter(Mandatory, ValueFromRemainingArguments)]
    [string[]] $Directories
)

$ErrorActionPreference = 'Stop'
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
$inheritance = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
$access = [Security.AccessControl.FileSystemAccessRule]::new(
    $user, 'FullControl', $inheritance, 'None', 'Allow'
)

function Test-PrivatePlanAcl($acl) {
    $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
    return (
        $acl.AreAccessRulesProtected -and $rules.Count -eq 1 -and
        $rules[0].IdentityReference -eq $user -and
        $rules[0].AccessControlType -eq $access.AccessControlType -and
        $rules[0].FileSystemRights -eq $access.FileSystemRights -and
        $rules[0].InheritanceFlags -eq $inheritance -and
        $rules[0].PropagationFlags -eq $access.PropagationFlags
    )
}

foreach ($directory in $Directories) {
    $item = Get-Item -LiteralPath $directory -Force
    if (!$item.PSIsContainer -or
        [IO.DriveInfo]::new($item.Root.FullName).DriveType -ne [IO.DriveType]::Fixed) {
        throw 'The Terraform plan directory must be an ordinary local directory.'
    }
    for ($ancestor = $item; $null -ne $ancestor; $ancestor = $ancestor.Parent) {
        if ($ancestor.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw 'The Terraform plan directory cannot traverse a junction or symbolic link.'
        }
    }
    foreach ($syncRoot in @($env:OneDrive, $env:OneDriveCommercial, $env:OneDriveConsumer)) {
        if ($syncRoot -and $item.FullName.StartsWith($syncRoot.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) {
            throw 'Set TP_OPS_OUT to a local directory outside OneDrive.'
        }
    }
    $acl = Get-Acl -LiteralPath $directory
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]) -ne $user) {
        throw 'The Windows user must own the Terraform plan directory.'
    }
    if (!(Test-PrivatePlanAcl $acl)) {
        $acl.SetAccessRuleProtection($true, $false)
        foreach ($rule in $acl.GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier])) {
            $acl.RemoveAccessRuleSpecific($rule)
        }
        $acl.AddAccessRule($access)
        Set-Acl -LiteralPath $directory -AclObject $acl
        if (!(Test-PrivatePlanAcl (Get-Acl -LiteralPath $directory))) {
            throw 'Could not verify the Windows access permissions for Terraform plans.'
        }
    }
}
