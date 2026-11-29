cask "lingua" do
  arch arm: "arm64", intel: "x64"

  version "2.4.0"
  sha256 arm:   "ccef05fc183fb662dc2a97e15796c1c2ed324268c664665b92660e652e61ce6d",
         intel: "6c84f13271d00527c30b05180502b69f07606260c36cdf0d2d34f27f4be443e9"

  url "https://github.com/johnny4young/lingua/releases/download/v#{version}/Lingua-#{version}-mac-#{arch}.dmg"
  name "Lingua"
  desc "Multi-language code runner for your desktop"
  homepage "https://linguacode.dev/"

  livecheck do
    url :url
    strategy :github_latest
  end

  auto_updates true
  depends_on macos: :ventura

  app "lingua.app"

  zap trash: [
    "~/Library/Application Support/Lingua",
    "~/Library/Caches/com.lingua.app",
    "~/Library/Logs/Lingua",
    "~/Library/Preferences/com.lingua.app.plist",
    "~/Library/Saved Application State/com.lingua.app.savedState",
  ]
end
