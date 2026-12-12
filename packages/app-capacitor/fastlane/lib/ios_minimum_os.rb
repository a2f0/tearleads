# frozen_string_literal: true

require 'open3'

# The oldest iOS the App target supports, and the objects of a static library
# built for a newer one. Xcode only warns when it links such an object into the
# App ("built for newer 'iOS' version"), and the object may call system
# functions an older supported iOS lacks.
module IosMinimumOs
  class Error < StandardError; end

  # Load commands that record an object's minimum OS, and the field holding it.
  MINIMUM_FIELDS = {
    'LC_BUILD_VERSION' => 'minos',
    'LC_VERSION_MIN_IPHONEOS' => 'version'
  }.freeze
  ARCHIVE_MEMBER_PATTERN = /\((?<member>[^()]+)\):\z/
  VERSION_PATTERN = /\A\d+(?:\.\d+)*\z/

  module_function

  # The target's IPHONEOS_DEPLOYMENT_TARGET in one build configuration, falling
  # back to the project's own setting as Xcode does.
  def app_deployment_target(project_path, target_name, configuration)
    require 'xcodeproj'
    project = Xcodeproj::Project.open(project_path)
    target = project.targets.find { |candidate| candidate.name == target_name }
    raise Error, "#{project_path} has no #{target_name} target" if target.nil?

    value = target.resolved_build_setting('IPHONEOS_DEPLOYMENT_TARGET', true)[configuration].to_s
    return value if VERSION_PATTERN.match?(value)

    raise Error, "#{target_name} (#{configuration}) sets no IPHONEOS_DEPLOYMENT_TARGET in #{project_path}"
  end

  def verify_libraries!(paths, deployment_target, otool_reader: method(:read_load_commands))
    paths.each { |path| verify_library!(path, deployment_target, otool_reader: otool_reader) }
  end

  # Fails unless every object in the library at path was built for
  # deployment_target or older. otool_reader returns `otool -l` output for a path.
  def verify_library!(path, deployment_target, otool_reader: method(:read_load_commands))
    minimums = object_minimums(otool_reader.call(path))
    raise Error, "Found no minimum iOS version in #{path}" if minimums.empty?

    newer = newer_than(minimums, deployment_target)
    return path if newer.empty?

    raise Error,
          "#{path} has objects built for a newer iOS than the App's #{deployment_target}: " \
          "#{newer.map { |member, version| "#{member} (#{version})" }.join(', ')}"
  end

  # Each object's minimum iOS, as [archive member, version] pairs.
  def object_minimums(otool_output)
    member = nil
    command = nil
    otool_output.each_line.with_object([]) do |line, minimums|
      text = line.strip
      if (match = ARCHIVE_MEMBER_PATTERN.match(text)) then member = match[:member]
      elsif text.start_with?('cmd ') then command = text.delete_prefix('cmd ')
      elsif (version = minimum_field(command, text)) then minimums << [member, version]
      end
    end
  end

  def minimum_field(command, text)
    field = MINIMUM_FIELDS[command]
    return nil if field.nil?

    name, value = text.split(/\s+/, 2)
    value if name == field && VERSION_PATTERN.match?(value.to_s)
  end

  def newer_than(minimums, deployment_target)
    limit = Gem::Version.new(deployment_target)
    minimums.select { |_member, version| Gem::Version.new(version) > limit }
  end

  def read_load_commands(path)
    stdout, stderr, status = Open3.capture3('xcrun', 'otool', '-l', path)
    raise Error, "otool could not read #{path}: #{stderr.strip}" unless status.success?

    stdout
  end
end
