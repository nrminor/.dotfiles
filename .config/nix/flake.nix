{
  description = "NRM macOS nix-darwin configuration";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
    nix-darwin.url = "github:LnL7/nix-darwin";
    nix-darwin.inputs.nixpkgs.follows = "nixpkgs";
  };

  outputs =
    inputs@{
      self,
      nix-darwin,
      ...
    }:
    let
      # Activation runs under sudo; builds normally run as the login user.
      sudoUser = builtins.getEnv "SUDO_USER";
      login = if sudoUser != "" then sudoUser else builtins.getEnv "USER";

      # Helper function to create a darwin system configuration
      mkDarwin =
        {
          system ? "aarch64-darwin",
          username,
        }:
        nix-darwin.lib.darwinSystem {
          inherit system;

          # specialArgs makes these values available to ALL modules
          specialArgs = {
            inherit inputs username;
          };

          modules = [
            ./modules/darwin
          ];
        };
    in
    {
      # macOS configurations
      darwinConfigurations = {
        "starter" = mkDarwin {
          username =
            if login == "" || login == "root" then
              throw "Run darwin-rebuild with --impure from a non-root account (sudo is supported)"
            else
              login;
        };
      };
    };
}
