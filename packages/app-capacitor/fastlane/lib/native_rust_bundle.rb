# frozen_string_literal: true

require 'cfpropertylist'
require 'open3'
require 'tmpdir'
require 'zip'
require_relative 'ios_minimum_os'
require_relative 'native_release_target'

CORE_PACKAGE_DIR = File.join(NATIVE_REPO_ROOT, 'packages/core')
IOS_NATIVE_XCFRAMEWORK_PATH = File.join(CORE_PACKAGE_DIR, 'pkg/mobile/TearleadsNative.xcframework')
IOS_NATIVE_XCFRAMEWORK_SLICE_PATHS = %w[
  ios-arm64/libtearleads_native.a
  ios-arm64-simulator/libtearleads_native.a
].freeze
IOS_NATIVE_REQUIRED_SYMBOLS = %w[
  tearleads_native_abi_version
  tearleads_native_free
  tearleads_native_sqlite_open_memory
  tearleads_native_sqlite_open_persistent
  tearleads_native_sqlite_exec
  tearleads_native_sqlite_close
  tearleads_native_engine_open_memory
  tearleads_native_engine_open_persistent
  tearleads_native_engine_call
  tearleads_native_engine_close
].freeze
ANDROID_NATIVE_JNI_LIBS_DIR = File.join(CORE_PACKAGE_DIR, 'pkg/mobile/android/jniLibs')
ANDROID_NATIVE_ABIS = %w[arm64-v8a x86_64].freeze
ANDROID_NATIVE_LIBRARY_NAMES = %w[
  libtearleads_native.so
  libtearleads_native_jni.so
].freeze

# Verifies prebuilt mobile native Rust artifacts and built iOS/Android release
# archives fail closed when Tearleads native libraries or symbols are absent.
module NativeRustBundle
  class VerificationError < StandardError; end

  # Parses Mach-O dyld exports and validates iOS XCFramework and IPA artifacts.
  module Ios
    ARCH_HEADER_PATTERN = /\[([^\]]+)\]:\s*$/
    EXPORT_SYMBOL_PATTERN = /^\s+0x[0-9a-fA-F]+\s+_(\S+)/

    module_function

    def verify_xcframework!(xcframework_path = IOS_NATIVE_XCFRAMEWORK_PATH)
      ensure_xcframework_present!(xcframework_path)
      missing = missing_xcframework_slices(xcframework_path)
      return xcframework_path if missing.empty?

      raise VerificationError,
            "TearleadsNative.xcframework is missing required static libraries: #{missing.join(', ')}"
    end

    def ensure_xcframework_present!(xcframework_path)
      unless File.directory?(xcframework_path)
        raise VerificationError,
              "TearleadsNative.xcframework was not built: #{xcframework_path}. " \
              'Run `bun run --cwd packages/core build:mobile:ios`.'
      end
      plist_path = File.join(xcframework_path, 'Info.plist')
      return if File.file?(plist_path)

      raise VerificationError, "TearleadsNative.xcframework is missing Info.plist: #{plist_path}"
    end

    def verify_ipa!(ipa_path, required_symbols: IOS_NATIVE_REQUIRED_SYMBOLS, symbol_reader: nil)
      raise VerificationError, "iOS IPA does not exist: #{ipa_path}" unless File.file?(ipa_path)

      with_extracted_ipa_executable(ipa_path) do |binary_path|
        ensure_required_symbols!(ipa_path, read_exports_by_arch(binary_path, symbol_reader), required_symbols)
      end
      ipa_path
    rescue Zip::Error => e
      raise VerificationError, "Failed to inspect iOS IPA #{ipa_path}: #{e.message}"
    end

    def parse_dyld_info_exports(output)
      arch = nil
      output.each_line.with_object({}) do |line, exports|
        if (m = ARCH_HEADER_PATTERN.match(line)) then exports[arch = m[1]] ||= Set.new
        elsif arch && (m = EXPORT_SYMBOL_PATTERN.match(line)) then exports[arch].add(m[1])
        end
      end
    end

    def missing_xcframework_slices(xcframework_path)
      IOS_NATIVE_XCFRAMEWORK_SLICE_PATHS.filter_map do |slice|
        full_path = File.join(xcframework_path, slice)
        full_path unless File.file?(full_path) && File.size(full_path).positive?
      end
    end

    def with_extracted_ipa_executable(ipa_path)
      Zip::File.open(ipa_path) do |zip_file|
        entry = find_ipa_executable_entry!(zip_file, ipa_path)
        Dir.mktmpdir('tearleads-ipa-verify-') do |temp_dir|
          binary_path = File.join(temp_dir, File.basename(entry.name))
          File.binwrite(binary_path, entry.get_input_stream.read)
          yield binary_path
        end
      end
    end

    def find_ipa_executable_entry!(zip_file, ipa_path)
      app_dir = find_ipa_app_dir!(zip_file, ipa_path)
      executable_path = "#{app_dir}/#{resolve_ipa_executable_name(zip_file, app_dir)}"
      entry = zip_file.find_entry(executable_path)
      return entry if entry && !entry.directory? && entry.size.positive?

      raise VerificationError, "iOS IPA #{ipa_path} is missing app executable #{executable_path}"
    end

    def find_ipa_app_dir!(zip_file, ipa_path)
      app_dirs = zip_file.filter_map { |entry| %r{\A(Payload/[^/]+\.app)/}.match(entry.name)&.[](1) }.uniq
      return app_dirs.first if app_dirs.length == 1

      raise VerificationError,
            "iOS IPA #{ipa_path} must contain exactly one Payload/*.app bundle (found #{app_dirs.length})"
    end

    def resolve_ipa_executable_name(zip_file, app_dir)
      info_entry = zip_file.find_entry("#{app_dir}/Info.plist")
      fallback = File.basename(app_dir, '.app')
      return fallback if info_entry.nil?

      executable = parse_plist_executable(info_entry.get_input_stream.read)
      executable.empty? ? fallback : executable
    rescue StandardError => e
      raise VerificationError, "Failed to parse #{app_dir}/Info.plist: #{e.message}"
    end

    def parse_plist_executable(raw_plist)
      parsed = CFPropertyList.native_types(CFPropertyList::List.new(data: raw_plist).value)
      parsed.is_a?(Hash) ? parsed['CFBundleExecutable'].to_s.strip : ''
    end

    def read_exports_by_arch(binary_path, symbol_reader)
      exports = symbol_reader ? symbol_reader.call(binary_path) : run_dyld_info_exports!(binary_path)
      return exports if exports.is_a?(Hash) && !exports.empty?

      raise VerificationError, "No Mach-O architecture exports found in #{binary_path}"
    end

    def run_dyld_info_exports!(binary_path)
      stdout, stderr, status = Open3.capture3('xcrun', 'dyld_info', '-exports', binary_path)
      raise VerificationError, "Failed to inspect Mach-O exports with dyld_info: #{stderr.strip}" unless status.success?

      parse_dyld_info_exports(stdout)
    end

    def ensure_required_symbols!(ipa_path, exports_by_arch, required_symbols)
      exports_by_arch.each do |arch, symbols|
        missing = required_symbols.reject { |symbol| symbols.include?(symbol) }
        next if missing.empty?

        raise VerificationError,
              "iOS IPA #{ipa_path} [#{arch}] is missing linked Tearleads native symbols: #{missing.join(', ')}"
      end
    end
  end

  # Resolves Android NDK paths and validates prebuilt jniLibs and AAB/APK bundles.
  module Android
    module_function

    def resolve_ndk_home(environment = ENV)
      explicit = first_non_empty_env(environment, %w[ANDROID_NDK_HOME ANDROID_NDK_ROOT])
      return explicit unless explicit.nil?

      discover_sdk_ndk(first_non_empty_env(environment, %w[ANDROID_HOME ANDROID_SDK_ROOT]))
    end

    def verify_jni_libs!(jni_libs_dir = ANDROID_NATIVE_JNI_LIBS_DIR)
      missing = required_jni_lib_paths(jni_libs_dir).reject do |path|
        File.file?(path) && File.size(path).positive?
      end
      return jni_libs_dir if missing.empty?

      raise VerificationError,
            "Android native Rust jniLibs are missing or empty: #{missing.join(', ')}. " \
            'Run `bun run --cwd packages/core build:mobile:android`.'
    end

    def verify_archive!(archive_path)
      raise VerificationError, "Android archive does not exist: #{archive_path}" unless File.file?(archive_path)

      lib_prefix = archive_lib_prefix!(archive_path)
      entries = read_archive_entries!(archive_path)
      verify_required_archive_libs!(archive_path, lib_prefix, entries)
      verify_packaged_abis_complete!(archive_path, lib_prefix, entries)
      archive_path
    end

    def first_non_empty_env(environment, names)
      names.filter_map do |key|
        value = environment[key].to_s.strip
        value unless value.empty?
      end.first
    end

    def discover_sdk_ndk(sdk_root)
      return nil if sdk_root.nil?

      ndk_parent = File.join(sdk_root, 'ndk')
      return nil unless File.directory?(ndk_parent)

      candidates = Dir.children(ndk_parent).filter_map do |entry|
        candidate = File.join(ndk_parent, entry)
        candidate if File.directory?(File.join(candidate, 'toolchains/llvm/prebuilt'))
      end
      candidates.max_by { |path| version_sort_key(File.basename(path)) }
    end

    def version_sort_key(version_name)
      version_name.split(/[^0-9]+/).reject(&:empty?).map(&:to_i)
    end

    def required_jni_lib_paths(jni_libs_dir)
      ANDROID_NATIVE_ABIS.product(ANDROID_NATIVE_LIBRARY_NAMES).map do |abi, library|
        File.join(jni_libs_dir, abi, library)
      end
    end

    def archive_lib_prefix!(archive_path)
      case File.extname(archive_path).downcase
      when '.aab' then 'base/lib'
      when '.apk' then 'lib'
      else
        raise VerificationError, "Unsupported Android archive format (expected .aab or .apk): #{archive_path}"
      end
    end

    def read_archive_entries!(archive_path)
      Zip::File.open(archive_path) do |zip_file|
        zip_file.each_with_object({}) do |entry, entries|
          entries[entry.name] = entry.size unless entry.directory?
        end
      end
    rescue Zip::Error => e
      raise VerificationError, "Failed to inspect Android archive #{archive_path}: #{e.message}"
    end

    def verify_required_archive_libs!(archive_path, lib_prefix, entries)
      missing = missing_archive_libs_for_abis(ANDROID_NATIVE_ABIS, lib_prefix, entries)
      return if missing.empty?

      raise VerificationError,
            "Android archive #{archive_path} is missing bundled Tearleads native libraries: #{missing.join(', ')}"
    end

    def verify_packaged_abis_complete!(archive_path, lib_prefix, entries)
      pattern = %r{\A#{Regexp.escape(lib_prefix)}/([^/]+)/[^/]+\.so\z}
      packaged_abis = entries.keys.filter_map { |name| pattern.match(name)&.[](1) }.uniq
      incomplete = missing_archive_libs_for_abis(packaged_abis, lib_prefix, entries)
      return if incomplete.empty?

      raise VerificationError,
            "Android archive #{archive_path} packages ABI directories missing Tearleads native libraries: " \
            "#{incomplete.join(', ')}"
    end

    def missing_archive_libs_for_abis(abis, lib_prefix, entries)
      abis.product(ANDROID_NATIVE_LIBRARY_NAMES).filter_map do |abi, library|
        entry_path = "#{lib_prefix}/#{abi}/#{library}"
        entry_path unless entries.fetch(entry_path, 0).positive?
      end
    end
  end

  module_function

  # minimum_ios is the App target's IPHONEOS_DEPLOYMENT_TARGET; no object in
  # either slice may be built for a newer iOS.
  def verify_ios_xcframework!(xcframework_path = IOS_NATIVE_XCFRAMEWORK_PATH, minimum_ios:, **)
    Ios.verify_xcframework!(xcframework_path)
    slices = IOS_NATIVE_XCFRAMEWORK_SLICE_PATHS.map { |slice| File.join(xcframework_path, slice) }
    IosMinimumOs.verify_libraries!(slices, minimum_ios, **)
    xcframework_path
  rescue IosMinimumOs::Error => e
    raise VerificationError, "#{e.message}. Rebuild with IPHONEOS_DEPLOYMENT_TARGET=#{minimum_ios}."
  end

  def verify_ios_ipa!(ipa_path, required_symbols: IOS_NATIVE_REQUIRED_SYMBOLS, symbol_reader: nil)
    Ios.verify_ipa!(ipa_path, required_symbols: required_symbols, symbol_reader: symbol_reader)
  end

  def resolve_android_ndk_home(environment = ENV)
    Android.resolve_ndk_home(environment)
  end

  def verify_android_jni_libs!(jni_libs_dir = ANDROID_NATIVE_JNI_LIBS_DIR)
    Android.verify_jni_libs!(jni_libs_dir)
  end

  def verify_android_archive!(archive_path)
    Android.verify_archive!(archive_path)
  end
end
